// Run with node --test scripts/test-content.mjs after npm ci.
// Uses synthetic Zotero objects and in-memory files only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const { outputFiles } = await build({
  entryPoints: [
    fileURLToPath(
      new URL("../src/modules/streamableMCPServer.ts", import.meta.url),
    ),
  ],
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

// Synthetic rich texts: Chinese, emoji (surrogate pairs), cross-paragraph, repeats, trailing empty lines.
const repeatSegment = "【重复片段】Alpha-测试段落内容，包含多字节字符与实验室🧪标记。";
const longMarkdown =
  "标题：合成长文档 🧪\n\n" +
  Array.from({ length: 45 }, (_, i) =>
    `第${i + 1}段：${repeatSegment} 边界字符🧪🔬𠮷测试，确保跨段与代理对不丢失。`,
  ).join("\n\n") +
  "\n\n"; // 末尾空段

const emojiBoundaryText =
  "A".repeat(999) + "🧪" + "B".repeat(50) + "𠮷" + "末尾内容\n\n";

const richNoteHtml =
  "<h1>合成笔记标题 🧪</h1>" +
  "<p>第一段中文内容，包含<b>加粗</b>与短句。</p>" +
  "<ul><li>列表项一 🧪</li><li>列表项二</li></ul>" +
  Array.from({ length: 20 }, (_, i) =>
    `<p>笔记段落 ${i + 1}：${repeatSegment}</p>`,
  ).join("") +
  "<p></p><p><br/></p>";

const cachedPdfText =
  "PDF缓存正文首页：研究方法与实验设计🧪。\n\n" +
  Array.from({ length: 30 }, (_, i) => `Page ${i + 1}: ${repeatSegment}`).join("\n\n") +
  "\n\n";

const hugeWebpageBody = "WebParagraph 🧪 中文网页正文内容。\n\n".repeat(20000); // > 500,000 chars
const hugeWebpageHtml = `<html><body><script>var secret=1;</script><p>${hugeWebpageBody}</p></body></html>`;

const files = new Map([
  ["D:\\synthetic\\long.md", longMarkdown],
  ["D:\\synthetic\\emoji.txt", emojiBoundaryText],
  ["D:\\synthetic\\empty.txt", ""],
  ["D:\\synthetic\\whitespace.md", "   \n\n  "],
  ["D:\\synthetic\\unreadable.txt", { error: Object.assign(new Error("EACCES: permission denied"), { name: "NotAllowedError", code: "EACCES" }) }],
  ["D:\\synthetic\\indexed.pdf", "%PDF-1.4"],
  ["D:\\synthetic\\indexed.pdf.cache", cachedPdfText],
  ["D:\\synthetic\\unindexed.pdf", "%PDF-1.4"],
  ["D:\\synthetic\\emptycache.pdf", "%PDF-1.4"],
  ["D:\\synthetic\\emptycache.pdf.cache", ""],
  ["D:\\synthetic\\data.bin", "BINARY"],
  ["D:\\synthetic\\webpage.html", hugeWebpageHtml],
]);

let parseTriggered = 0;

function makeAttachment(id, key, parentItem, opts) {
  return {
    id,
    key,
    itemType: "attachment",
    parentItem,
    libraryID: 1,
    attachmentContentType: opts.contentType ?? "text/plain",
    attachmentFilename: opts.filename ?? `${key}.txt`,
    attachmentLinkMode: opts.linkMode ?? 0,
    attachmentCharset: "utf-8",
    isAttachment: () => true,
    isNote: () => false,
    isAnnotation: () => false,
    isRegularItem: () => false,
    isPDFAttachment: () => (opts.contentType ?? "") === "application/pdf",
    getFilePath: () => (opts.filePath === undefined ? false : opts.filePath),
    getField: (f) => (f === "title" ? opts.title || opts.filename || key : ""),
    getAnnotations: () => opts.annotations || [],
    get attachmentText() {
      parseTriggered++;
      throw new Error("Auto PDF extraction must not be triggered");
    },
  };
}

function makeNote(id, key, parentItem, html) {
  return {
    id,
    key,
    itemType: "note",
    parentItem,
    libraryID: 1,
    dateModified: "2026-12-14T00:00:00Z",
    isAttachment: () => false,
    isNote: () => true,
    isAnnotation: () => false,
    isRegularItem: () => false,
    getNote: () => html,
    getNoteTitle: () => "Synthetic Note",
    getTags: () => [],
  };
}

// 125 annotations on a single attachment (for >100 annotation pagination and budget tests)
const bulkPdfAttachment = {
  id: 200,
  key: "BULKPDF1",
  isPDFAttachment: () => true,
  isAttachment: () => true,
  attachmentContentType: "application/pdf",
  attachmentFilename: "bulk.pdf",
  getFilePath: () => "D:\\synthetic\\indexed.pdf",
  getAnnotations: () => bulkAnnotations,
};

const bulkAnnotations = Array.from({ length: 125 }, (_, i) => {
  const page = Math.floor(i / 25) + 1;
  const sortStr = `${String(page).padStart(5, "0")}|${String(i).padStart(6, "0")}|00001`;
  return {
    id: 1000 + i,
    key: "BANN" + String(i).padStart(4, "0"),
    itemType: "annotation",
    parentItem: bulkPdfAttachment,
    isAnnotation: () => true,
    isNote: () => false,
    annotationType: "highlight",
    annotationText:
      i === 0
        ? "A".repeat(49) + "🧪" + "超出预览限制的长高亮正文内容，包含中文与重复片段。".repeat(4)
        : `批注编号 #${String(i + 1).padStart(3, "0")}：${"🧪中文高亮".repeat(12)}`,
    annotationComment:
      i === 0
        ? "B".repeat(149) + "🔬" + "超出150字符的评论内容，防止代理对被截断。".repeat(3)
        : `评论 #${i + 1}`,
    annotationColor: "#ffd400",
    annotationPageLabel: String(page),
    annotationSortIndex: sortStr,
    getTags: () => [{ tag: "bulk" }],
    dateAdded: "2026-12-14T00:00:00Z",
    dateModified: "2026-12-14T00:00:00Z",
  };
});

const itemsById = new Map();
const itemsByKey = new Map();

function registerItem(obj) {
  itemsById.set(obj.id, obj);
  itemsByKey.set(obj.key, obj);
  return obj;
}

const docLong = registerItem({
  id: 1,
  key: "DOCLONG1",
  itemType: "journalArticle",
  libraryID: 1,
  isAttachment: () => false,
  isNote: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Synthetic Long Document",
  getField: (f) => (f === "abstractNote" ? "  摘要内容 🧪 中文摘要。  " : f === "title" ? "Synthetic Long Document" : ""),
  getCreators: () => [],
  getTags: () => [],
  getAttachments: () => [10, 11, 12],
  getNotes: () => [20],
});

const attLongMd = registerItem(makeAttachment(10, "ATTLONG1", docLong, {
  contentType: "text/markdown",
  filename: "long.md",
  filePath: "D:\\synthetic\\long.md",
}));
const attEmojiTxt = registerItem(makeAttachment(11, "ATTEMOJ1", docLong, {
  contentType: "text/plain",
  filename: "emoji.txt",
  filePath: "D:\\synthetic\\emoji.txt",
}));
const attIndexedPdf = registerItem(makeAttachment(12, "ATTPDF01", docLong, {
  contentType: "application/pdf",
  filename: "indexed.pdf",
  filePath: "D:\\synthetic\\indexed.pdf",
}));
const noteLong = registerItem(makeNote(20, "NOTELNG1", docLong, richNoteHtml));

const docStates = registerItem({
  id: 2,
  key: "DOCSTAT1",
  itemType: "journalArticle",
  libraryID: 1,
  isAttachment: () => false,
  isNote: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Status Matrix Doc",
  getField: () => "",
  getCreators: () => [],
  getTags: () => [],
  getAttachments: () => [30, 31, 32, 33, 34, 35, 36],
  getNotes: () => [40],
});

const attEmpty = registerItem(makeAttachment(30, "ATTEMPT1", docStates, {
  contentType: "text/plain",
  filename: "empty.txt",
  filePath: "D:\\synthetic\\empty.txt",
}));
const attMissing = registerItem(makeAttachment(31, "ATTMISS1", docStates, {
  contentType: "text/markdown",
  filename: "missing.md",
  filePath: "D:\\synthetic\\does-not-exist.md",
}));
const attNoPath = registerItem(makeAttachment(32, "ATTNOPA1", docStates, {
  contentType: "text/markdown",
  filename: "nopath.md",
  filePath: false,
}));
const attReadErr = registerItem(makeAttachment(33, "ATTRERR1", docStates, {
  contentType: "text/plain",
  filename: "unreadable.txt",
  filePath: "D:\\synthetic\\unreadable.txt",
}));
const attUnindexedPdf = registerItem(makeAttachment(34, "ATTUNIN1", docStates, {
  contentType: "application/pdf",
  filename: "unindexed.pdf",
  filePath: "D:\\synthetic\\unindexed.pdf",
}));
const attMissingPdf = registerItem(makeAttachment(35, "ATTMPDF1", docStates, {
  contentType: "application/pdf",
  filename: "missing.pdf",
  filePath: "D:\\synthetic\\missing.pdf",
}));
const attUnsupported = registerItem(makeAttachment(36, "ATTBIN01", docStates, {
  contentType: "application/octet-stream",
  filename: "data.bin",
  filePath: "D:\\synthetic\\data.bin",
}));
const noteEmpty = registerItem(makeNote(40, "NOTEEMP1", docStates, "   <p></p>  "));

const docEmpty = registerItem({
  id: 3,
  key: "DOCEMPT1",
  itemType: "journalArticle",
  libraryID: 1,
  isAttachment: () => false,
  isNote: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Empty Doc",
  getField: () => "",
  getCreators: () => [],
  getTags: () => [],
  getAttachments: () => [],
  getNotes: () => [],
});

const docWeb = registerItem({
  id: 4,
  key: "DOCWEB01",
  itemType: "webpage",
  libraryID: 1,
  isAttachment: () => false,
  isNote: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Huge Webpage",
  getField: (f) => (f === "url" ? "https://example.test/huge" : ""),
  getCreators: () => [],
  getTags: () => [],
  getAttachments: () => [50],
  getNotes: () => [],
});
const attWeb = registerItem(makeAttachment(50, "ATTWEB01", docWeb, {
  contentType: "text/html",
  filename: "webpage.html",
  filePath: "D:\\synthetic\\webpage.html",
}));

const docBulk = registerItem({
  id: 5,
  key: "DOCBULK1",
  itemType: "journalArticle",
  libraryID: 1,
  isAttachment: () => false,
  isNote: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Bulk Annotations Doc",
  getField: () => "",
  getCreators: () => [],
  getTags: () => [],
  getAttachments: () => [200],
  getNotes: () => [],
});
registerItem(bulkPdfAttachment);
for (const a of bulkAnnotations) registerItem(a);

const emptyCachePdf = registerItem(makeAttachment(37, "ATTEPDF1", docStates, {
  contentType: "application/pdf",
  filename: "emptycache.pdf",
  filePath: "D:\\synthetic\\emptycache.pdf",
}));

globalThis.ztoolkit = { log() {} };
globalThis.IOUtils = {
  async exists(path) {
    return files.has(path);
  },
  async readUTF8(path) {
    if (!files.has(path)) {
      throw Object.assign(new Error(`File not found: ${path}`), { name: "NotFoundError" });
    }
    const entry = files.get(path);
    if (entry && typeof entry === "object" && entry.error) {
      throw entry.error;
    }
    return entry;
  },
};

globalThis.Zotero = {
  Libraries: { userLibraryID: 1 },
  Prefs: { get: () => undefined },
  ItemTypes: { getName: () => "journalArticle" },
  CreatorTypes: { getName: () => "author" },
  FullText: {
    isCachedMIMEType: (type) => type === "application/pdf",
    getItemCacheFile: (att) => {
      const fp = att.getFilePath?.();
      return fp ? { path: `${fp}.cache`, exists: () => files.has(`${fp}.cache`) } : null;
    },
    indexItems: async () => {
      parseTriggered++;
      throw new Error("indexItems must not be called");
    },
  },
  File: {
    getContentsAsync: async (path) => IOUtils.readUTF8(path),
  },
  Items: {
    get: (idOrIds) =>
      Array.isArray(idOrIds)
        ? idOrIds.map((id) => itemsById.get(id)).filter(Boolean)
        : (itemsById.get(idOrIds) ?? null),
    getAsync: async (ids) => ids.map((id) => itemsById.get(id)).filter(Boolean),
    getByLibraryAndKeyAsync: async (library, key) =>
      library === 1 ? (itemsByKey.get(key) ?? null) : null,
  },
  Search: class {
    conditions = [];
    addCondition(...args) {
      this.conditions.push(args);
    }
    async search() {
      const isAnn = this.conditions.some(([k, , v]) => k === "itemType" && v === "annotation");
      if (isAnn) return bulkAnnotations.map((a) => a.id);
      return [];
    }
  },
};

const server = new StreamableMCPServer();

async function call(name, args) {
  const response = await server.handleMCPRequest(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  );
  const rpc = JSON.parse(response.body);
  assert.equal(rpc.error, undefined, rpc.error?.message);
  return JSON.parse(rpc.result.content[0].text);
}

test("get_content schema aligns with actual mode limits and exposes offset/maxLength/maxTokens", async () => {
  const resp = await server.handleMCPRequest(
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  );
  const { tools } = JSON.parse(resp.body).result;
  const getContent = tools.find((t) => t.name === "get_content");
  assert.ok(getContent);
  assert.ok(getContent.inputSchema.properties.offset, "schema should expose offset");
  assert.ok(getContent.inputSchema.properties.maxLength, "schema should expose maxLength");
  assert.ok(getContent.inputSchema.properties.maxTokens, "schema should expose maxTokens");
  assert.match(getContent.inputSchema.properties.mode.description, /1000|1,?000/);
  assert.match(getContent.inputSchema.properties.mode.description, /4000|4,?000/);
  assert.match(getContent.inputSchema.properties.mode.description, /8000|8,?000/);
});

test("preview mode explicitly marks truncation without scrambling sentences or splitting surrogate pairs", async () => {
  const prev = await call("get_content", {
    attachmentKey: attEmojiTxt.key,
    mode: "minimal",
  });
  assert.equal(prev.status, "ok");
  assert.equal(prev.truncated, true);
  assert.equal(prev.hasMore, true);
  assert.equal(prev.lengthUnit, "utf16");
  assert.equal(prev.source, "file");
  assert.equal(hasLoneSurrogate(prev.content), false);
  assert.equal(prev.content, emojiBoundaryText.slice(0, prev.nextOffset));

  // Complete stitching from preview's nextOffset recovers exact baseline including trailing empty lines
  const rest = await call("get_content", {
    attachmentKey: attEmojiTxt.key,
    mode: "complete",
    offset: prev.nextOffset,
  });
  assert.equal(rest.hasMore, false);
  assert.equal(hasLoneSurrogate(rest.content), false);
  assert.equal(prev.content + rest.content, emojiBoundaryText);
});

test("complete mode chunked offset reading stitches long markdown, HTML notes, and huge webpages verbatim", async () => {
  // 1. Long markdown with repeated fragments and trailing empty lines (末尾空段)
  let offset = 0;
  let stitched = "";
  let chunks = 0;
  while (true) {
    const res = await call("get_content", {
      attachmentKey: attLongMd.key,
      mode: "complete",
      offset,
      maxLength: 500,
    });
    assert.equal(res.status, "ok");
    assert.equal(res.lengthUnit, "utf16");
    assert.equal(res.totalLength, longMarkdown.length);
    assert.equal(hasLoneSurrogate(res.content), false);
    stitched += res.content;
    chunks++;
    if (!res.hasMore) break;
    assert.ok(res.nextOffset > offset);
    offset = res.nextOffset;
    assert.ok(chunks < 100);
  }
  assert.equal(stitched, longMarkdown);
  assert.ok(stitched.endsWith("\n\n"), "trailing empty paragraphs must be preserved");

  // Offset at exact end and beyond end must not loop or fail
  const atEnd = await call("get_content", {
    attachmentKey: attLongMd.key,
    mode: "complete",
    offset: longMarkdown.length,
    maxLength: 500,
  });
  assert.equal(atEnd.content, "");
  assert.equal(atEnd.length, 0);
  assert.equal(atEnd.hasMore, false);
  assert.equal(atEnd.nextOffset, undefined);

  // maxLength=1 right on a surrogate pair must advance by 2 without stalling
  const singleSurrogate = await call("get_content", {
    attachmentKey: attEmojiTxt.key,
    mode: "complete",
    offset: 999,
    maxLength: 1,
  });
  assert.equal(singleSurrogate.content, "🧪");
  assert.equal(singleSurrogate.nextOffset, 1001);

  // 2. Item-level chunking across abstract + attachments + notes + webpage
  const fullNoteBaseline = await call("get_content", {
    itemKey: docLong.key,
    include: { abstract: false, attachments: false, pdf: false, notes: true, webpage: false },
    mode: "complete",
  });
  const noteFullText = fullNoteBaseline.content.notes[0].content;
  assert.ok(noteFullText.includes("合成笔记标题"), "note heading preserved");
  assert.ok(noteFullText.includes("列表项一 🧪"), "note list and emoji preserved");
  assert.ok(noteFullText.includes("笔记段落 20"), "complete note must not drop later sentences");

  // Read docLong across all sources in 700-unit chunks and stitch per source
  let itemOffset = 0;
  let stitchedAbstract = "";
  const stitchedAtts = new Map();
  const stitchedNotes = new Map();
  let steps = 0;
  while (true) {
    const page = await call("get_content", {
      itemKey: docLong.key,
      mode: "complete",
      offset: itemOffset,
      maxLength: 700,
    });
    assert.equal(page.metadata.lengthUnit, "utf16");
    if (page.content.abstract) {
      assert.equal(hasLoneSurrogate(page.content.abstract.content), false);
      stitchedAbstract += page.content.abstract.content;
    }
    for (const att of page.content.attachments || []) {
      assert.equal(hasLoneSurrogate(att.content), false);
      stitchedAtts.set(att.attachmentKey, (stitchedAtts.get(att.attachmentKey) || "") + att.content);
    }
    for (const n of page.content.notes || []) {
      assert.equal(hasLoneSurrogate(n.content), false);
      stitchedNotes.set(n.noteKey, (stitchedNotes.get(n.noteKey) || "") + n.content);
    }
    steps++;
    if (!page.metadata.hasMore) break;
    assert.ok(page.metadata.nextOffset > itemOffset);
    itemOffset = page.metadata.nextOffset;
    assert.ok(steps < 50);
  }
  assert.equal(stitchedAbstract, "摘要内容 🧪 中文摘要。");
  assert.equal(stitchedAtts.get(attLongMd.key), longMarkdown);
  assert.equal(stitchedAtts.get(attEmojiTxt.key), emojiBoundaryText);
  assert.equal(stitchedAtts.get(attIndexedPdf.key), cachedPdfText);
  assert.equal(stitchedNotes.get(noteLong.key), noteFullText);

  // 3. Huge webpage (> 500,000 chars) must not silently chop in complete mode
  const fullWeb = await call("get_content", {
    attachmentKey: attWeb.key,
    mode: "complete",
  });
  assert.equal(fullWeb.status, "ok");
  assert.equal(fullWeb.truncated, false);
  assert.ok(fullWeb.content.length > 500000);
});

// F06 fix fixtures: cross-source pagination and oversized HTML coverage.
const docMulti = registerItem({
  id: 60,
  key: "DOCMULT1",
  itemType: "journalArticle",
  libraryID: 1,
  isAttachment: () => false,
  isNote: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Cross Source Doc",
  getField: (f) => (f === "abstractNote" ? "A😀B" : ""),
  getCreators: () => [],
  getTags: () => [],
  getAttachments: () => [61, 62],
  getNotes: () => [],
});
const attMulti1 = registerItem(makeAttachment(61, "ATTMUL01", docMulti, {
  contentType: "text/plain",
  filename: "m1.txt",
  filePath: "D:\\synthetic\\m1.txt",
}));
const attMulti2 = registerItem(makeAttachment(62, "ATTMUL02", docMulti, {
  contentType: "text/plain",
  filename: "m2.txt",
  filePath: "D:\\synthetic\\m2.txt",
}));
files.set("D:\\synthetic\\m1.txt", "CD");
files.set("D:\\synthetic\\m2.txt", "E𠮷F");

const docHugeHtml = registerItem({
  id: 63,
  key: "DOCHUG01",
  itemType: "journalArticle",
  libraryID: 1,
  isAttachment: () => false,
  isNote: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Oversized HTML Doc",
  getField: () => "",
  getCreators: () => [],
  getTags: () => [],
  getAttachments: () => [64],
  getNotes: () => [],
});
const attHugeHtml = registerItem(makeAttachment(64, "ATTHUG01", docHugeHtml, {
  contentType: "text/html",
  filename: "huge-a.html",
  filePath: "D:\\synthetic\\huge-a.html",
}));
const attHugeAttr = registerItem(makeAttachment(67, "ATTHAT01", docHugeHtml, {
  contentType: "text/html",
  filename: "huge-attr.html",
  filePath: "D:\\synthetic\\huge-attr.html",
}));

const docHugeWeb = registerItem({
  id: 65,
  key: "DOCHWB01",
  itemType: "webpage",
  libraryID: 1,
  isAttachment: () => false,
  isNote: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Oversized Webpage Doc",
  getField: (f) => (f === "url" ? "https://example.test/oversized" : ""),
  getCreators: () => [],
  getTags: () => [],
  getAttachments: () => [66],
  getNotes: () => [],
});
const attHugeWeb = registerItem(makeAttachment(66, "ATTHWB01", docHugeWeb, {
  contentType: "text/html",
  filename: "huge-web.html",
  filePath: "D:\\synthetic\\huge-web.html",
}));

test("cross-source pagination stops at unread text instead of skipping to the next source (budget 1/2/3)", async () => {
  const sourceTotals = [4, 2, 4]; // "A😀B" | "CD" | "E𠮷F"
  const expected = "A😀BCDE𠮷F";

  for (const budget of [1, 2, 3]) {
    let offset = 0;
    let steps = 0;
    let lastOffset = -1;
    const perSource = ["", "", ""];

    while (steps < 40) {
      const page = await call("get_content", {
        itemKey: docMulti.key,
        mode: "complete",
        include: { notes: false, webpage: false },
        offset,
        maxLength: budget,
      });
      assert.equal(page.metadata.lengthUnit, "utf16");
      // A budget of 1 may legitimately return 2 units when a surrogate pair
      // starts exactly at the offset; nothing beyond that is allowed.
      assert.ok(page.metadata.returnedLength <= Math.max(budget, 2), `budget ${budget} must bound every page`);

      const indices = [];
      const texts = [];
      if (page.content.abstract) {
        indices.push(0);
        texts.push(page.content.abstract.content);
        perSource[0] += page.content.abstract.content;
      }
      for (const att of page.content.attachments || []) {
        indices.push(att.attachmentKey === attMulti1.key ? 1 : 2);
        texts.push(att.content);
        perSource[att.attachmentKey === attMulti1.key ? 1 : 2] += att.content;
      }
      for (const text of texts) {
        assert.equal(hasLoneSurrogate(text), false, `budget ${budget}: no split surrogate pairs`);
      }

      // A page must never start a later source while an earlier one is unfinished.
      for (const idx of indices) {
        for (let prev = 0; prev < idx; prev++) {
          assert.equal(
            perSource[prev].length,
            sourceTotals[prev],
            `budget ${budget}: source ${idx} was read while source ${prev} still had unread text`,
          );
        }
      }

      steps++;
      if (!page.metadata.hasMore) break;
      assert.ok(page.metadata.nextOffset > offset, `budget ${budget}: nextOffset must advance`);
      assert.ok(page.metadata.nextOffset !== lastOffset, `budget ${budget}: nextOffset must not repeat`);
      lastOffset = page.metadata.nextOffset;
      offset = page.metadata.nextOffset;
    }

    assert.equal(steps < 40, true, `budget ${budget}: pagination must terminate`);
    assert.equal(perSource[0], "A😀B", `budget ${budget}: abstract reconstructed verbatim`);
    assert.equal(perSource[1], "CD", `budget ${budget}: first attachment reconstructed verbatim`);
    assert.equal(perSource[2], "E𠮷F", `budget ${budget}: last attachment reconstructed verbatim`);
    assert.equal(perSource.join(""), expected, `budget ${budget}: full stream reconstructed verbatim`);
  }

  // Regression: budget 2 at offset 0 must return only the abstract prefix.
  const firstPage = await call("get_content", {
    itemKey: docMulti.key,
    mode: "complete",
    include: { notes: false, webpage: false },
    offset: 0,
    maxLength: 2,
  });
  assert.equal(firstPage.content.abstract.content, "A");
  assert.equal(firstPage.content.attachments, undefined, "must not borrow from the next source");
  assert.equal(firstPage.metadata.nextOffset, 1);

  const secondPage = await call("get_content", {
    itemKey: docMulti.key,
    mode: "complete",
    include: { notes: false, webpage: false },
    offset: 1,
    maxLength: 2,
  });
  assert.equal(secondPage.content.abstract.content, "😀");
  assert.equal(secondPage.content.attachments, undefined);

  // Offset exactly at the end of the whole stream must not loop or fail.
  const atEnd = await call("get_content", {
    itemKey: docMulti.key,
    mode: "complete",
    include: { notes: false, webpage: false },
    offset: expected.length,
    maxLength: 3,
  });
  assert.equal(atEnd.metadata.hasMore, false);
  assert.equal(atEnd.content.abstract, undefined);
  assert.equal(atEnd.content.attachments, undefined);
});

test("oversized HTML attachments and webpages keep their tail instead of silent truncation", async () => {
  files.set("D:\\synthetic\\huge-a.html", "<p>" + "a".repeat(10000001) + "TAIL-END</p>");

  const full = await call("get_content", { attachmentKey: attHugeHtml.key, mode: "complete" });
  assert.equal(full.status, "ok");
  assert.equal(full.truncated, false);
  assert.equal(full.hasMore, false);
  assert.equal(full.source, "html_file");
  assert.equal(hasLoneSurrogate(full.content), false);
  assert.ok(full.content.length > 10000000, "content beyond the former 10M cap must be kept");
  assert.ok(full.content.endsWith("TAIL-END"), "HTML tail must survive");
  assert.equal(full.totalLength, full.content.length);
  assert.equal(full.htmlFormatMode, "chunked");
  assert.ok(full.htmlChunkCount >= 2);

  // Continued reading near the end must expose the same tail with stable offsets.
  const tailPage = await call("get_content", {
    attachmentKey: attHugeHtml.key,
    mode: "complete",
    offset: full.totalLength - 200,
    maxLength: 200,
  });
  assert.equal(tailPage.hasMore, false);
  assert.ok(tailPage.content.includes("TAIL-END"), "resumed read must reach the tail");
  assert.equal(tailPage.totalLength, full.totalLength);

  const pastEnd = await call("get_content", {
    attachmentKey: attHugeHtml.key,
    mode: "complete",
    offset: full.totalLength,
    maxLength: 200,
  });
  assert.equal(pastEnd.content, "");
  assert.equal(pastEnd.hasMore, false);

  // Webpage path: script bodies must not leak across chunk boundaries, tail must survive.
  const scriptMarker = "SECRET_LEAK_TOKEN";
  files.set(
    "D:\\synthetic\\huge-web.html",
    "<html><body><p>" + "b".repeat(4800000) +
      "<script>var " + scriptMarker + "=1;/*" + "x".repeat(700000) + "*/</script>" +
      "c".repeat(4800000) + "WEB-TAIL-END</p></body></html>",
  );

  const web = await call("get_content", {
    itemKey: docHugeWeb.key,
    mode: "complete",
    include: { abstract: false, attachments: false, pdf: false, notes: false, webpage: true },
  });
  assert.equal(web.metadata.status, "ok");
  assert.ok(web.content.webpage, "webpage section must be present");
  assert.equal(web.content.webpage.source, "webpage_snapshot");
  assert.equal(web.content.webpage.htmlFormatMode, "chunked");
  assert.equal(hasLoneSurrogate(web.content.webpage.content), false);
  assert.ok(web.content.webpage.content.endsWith("WEB-TAIL-END"), "webpage tail must survive");
  assert.equal(web.content.webpage.content.includes(scriptMarker), false, "script bodies must stay stripped");
  assert.equal(web.metadata.totalLength, web.content.webpage.content.length);

  // A chunk boundary must never split a tag: a multi-megabyte data: URI
  // attribute would otherwise surface as base64 text once parsed per chunk.
  const attributePayload = "Q".repeat(3000000);
  files.set(
    "D:\\synthetic\\huge-attr.html",
    "<html><body><p>" + "h".repeat(10000000) +
      '<img src="data:image/png;base64,' + attributePayload + '">' +
      "<p>ATTR-TAIL-END</p></body></html>",
  );
  const attr = await call("get_content", { attachmentKey: attHugeAttr.key, mode: "complete" });
  assert.equal(attr.status, "ok");
  assert.equal(attr.content.includes("QQQQQQQQQQQQQQQQQQQQ"), false, "attribute payload must not leak into text");
  assert.ok(attr.content.endsWith("ATTR-TAIL-END"), "tail after an oversized attribute must survive");
  assert.ok(attr.content.length > 10000000 && attr.content.length < 10100000);
  assert.equal(hasLoneSurrogate(attr.content), false);
});

test("a standalone PDF addressed as itemKey stays skipped with both attachment flags off", async () => {
  const pdf = registerItem(makeAttachment(8011, "PDFALONE", null, {
    contentType: "application/pdf",
    filename: "standalone.pdf",
    filePath: attIndexedPdf.getFilePath(),
  }));
  const before = parseTriggered;
  const result = await call("get_content", {
    itemKey: pdf.key,
    mode: "complete",
    include: { pdf: false, attachments: false, notes: false, abstract: false, webpage: false },
  });
  const entries = result.content.attachments;
  assert.equal(entries.length, 1);
  assert.equal(entries[0].attachmentKey, pdf.key);
  assert.equal(entries[0].status, "skipped");
  assert.equal(entries[0].length, 0);
  assert.equal(parseTriggered, before);
});

test("get_content distinguishes empty, unindexed, missing_file, read_error, and skipped without auto-parsing", async () => {
  const beforeParse = parseTriggered;

  // Empty text file
  const emptyRes = await call("get_content", { attachmentKey: attEmpty.key, mode: "complete" });
  assert.equal(emptyRes.status, "empty");
  assert.equal(emptyRes.content, "");

  // Empty PDF cache
  const emptyPdfRes = await call("get_content", { attachmentKey: emptyCachePdf.key, mode: "complete" });
  assert.equal(emptyPdfRes.status, "empty");

  // Unindexed PDF (file exists, no .zotero-ft-cache)
  const unindexedRes = await call("get_content", { attachmentKey: attUnindexedPdf.key, mode: "complete" });
  assert.equal(unindexedRes.status, "unindexed");
  assert.equal(unindexedRes.content, "");

  // Missing file (path missing on disk, and path=false)
  const missingRes = await call("get_content", { attachmentKey: attMissing.key, mode: "complete" });
  assert.equal(missingRes.status, "missing_file");
  const noPathRes = await call("get_content", { attachmentKey: attNoPath.key, mode: "complete" });
  assert.equal(noPathRes.status, "missing_file");
  const missingPdfRes = await call("get_content", { attachmentKey: attMissingPdf.key, mode: "complete" });
  assert.equal(missingPdfRes.status, "missing_file");

  // Read error
  const readErrRes = await call("get_content", { attachmentKey: attReadErr.key, mode: "complete" });
  assert.equal(readErrRes.status, "read_error");
  assert.match(readErrRes.error || "", /EACCES|permission/i);

  // maxTokens budget on get_content truncates cleanly at UTF-16 boundary and continues via nextOffset
  const budgeted = await call("get_content", {
    attachmentKey: attEmojiTxt.key,
    mode: "complete",
    maxTokens: 100,
  });
  assert.equal(budgeted.truncated, true);
  assert.equal(budgeted.hasMore, true);
  assert.equal(hasLoneSurrogate(budgeted.content), false);
  const budgetedRest = await call("get_content", {
    attachmentKey: attEmojiTxt.key,
    mode: "complete",
    offset: budgeted.nextOffset,
  });
  assert.equal(budgeted.content + budgetedRest.content, emojiBoundaryText);

  // maxAttachments overflow in minimal mode marks extra attachments as skipped
  const overflowRes = await call("get_content", { itemKey: docStates.key, mode: "minimal" });
  assert.ok(
    overflowRes.metadata.sourceStatus.attachments.some((a) => a.status === "skipped" && a.statusReason === "max_attachments_limit"),
    "attachments beyond maxAttachments should be reported as skipped",
  );

  // Unsupported binary skipped
  const binRes = await call("get_content", { attachmentKey: attUnsupported.key, mode: "complete" });
  assert.equal(binRes.status, "skipped");

  // format=text on missing/unindexed attachment must not crash
  const textMissing = await call("get_content", {
    attachmentKey: attMissing.key,
    format: "text",
    mode: "complete",
  });
  assert.equal(typeof textMissing, "string");

  // include.pdf=false skips PDFs explicitly while keeping attachments when attachments=true
  const pdfSkipped = await call("get_content", {
    itemKey: docLong.key,
    include: { pdf: false, attachments: true, notes: false, abstract: false, webpage: false },
    mode: "complete",
  });
  const skippedPdfAtt = pdfSkipped.content.attachments.find((a) => a.attachmentKey === attIndexedPdf.key);
  assert.equal(skippedPdfAtt.status, "skipped");
  assert.equal(skippedPdfAtt.statusReason, "excluded_by_include_pdf");

  // Both pdf=false and attachments=false omits attachments entirely
  const onlyAbstract = await call("get_content", {
    itemKey: docLong.key,
    include: { pdf: false, attachments: false, notes: false, abstract: true, webpage: false },
    mode: "complete",
  });
  assert.equal(onlyAbstract.content.attachments, undefined);
  assert.deepEqual(onlyAbstract.metadata.sources, ["abstract"]);

  // Item with no sources at all -> empty
  const docEmptyRes = await call("get_content", { itemKey: docEmpty.key, mode: "complete" });
  assert.equal(docEmptyRes.metadata.status, "empty");

  // Item with mixed failure states reports distinct per-attachment statuses
  const docStatRes = await call("get_content", { itemKey: docStates.key, mode: "complete" });
  const byKey = new Map(docStatRes.content.attachments.map((a) => [a.attachmentKey, a.status]));
  assert.equal(byKey.get(attEmpty.key), "empty");
  assert.equal(byKey.get(attMissing.key), "missing_file");
  assert.equal(byKey.get(attNoPath.key), "missing_file");
  assert.equal(byKey.get(attReadErr.key), "read_error");
  assert.equal(byKey.get(attUnindexedPdf.key), "unindexed");
  assert.equal(byKey.get(attMissingPdf.key), "missing_file");
  assert.equal(byKey.get(attUnsupported.key), "skipped");
  assert.equal(parseTriggered, beforeParse, "must never trigger automatic PDF extraction");
});

test("single attachment with 125 annotations handles complete defaults, pagination, budget truncation, and surrogate safety", async () => {
  // Complete mode without explicit limit returns all 125 annotations (not capped at 20!)
  const allComplete = await call("get_annotations", {
    itemKey: docBulk.key,
    types: ["highlight"],
    mode: "complete",
  });
  assert.equal(allComplete.data.length, 125);
  assert.equal(allComplete.metadata.pagination.total, 125);

  // Complete pagination (50 + 50 + 25) + boundary checks
  const seen = [];
  for (const offset of [0, 50, 100]) {
    const p = await call("get_annotations", {
      itemKey: docBulk.key,
      types: ["highlight"],
      mode: "complete",
      limit: 50,
      offset,
    });
    seen.push(...p.data.map((d) => d.id));
  }
  assert.equal(seen.length, 125);
  assert.equal(new Set(seen).size, 125);

  const pastEnd = await call("get_annotations", {
    itemKey: docBulk.key,
    types: ["highlight"],
    mode: "complete",
    limit: 50,
    offset: 125,
  });
  assert.equal(pastEnd.data.length, 0);
  assert.equal(pastEnd.metadata.pagination.hasMore, false);

  // Preview mode does not split surrogate pairs at 50 / 150 limits
  const prev = await call("get_annotations", {
    itemKey: docBulk.key,
    types: ["highlight"],
    mode: "preview",
    limit: 5,
    offset: 0,
  });
  assert.equal(prev.data[0].truncated, true);
  assert.equal(hasLoneSurrogate(prev.data[0].text), false);
  assert.equal(hasLoneSurrogate(prev.data[0].comment), false);

  // Budget truncation across 125 annotations must not drop skipped items across pages
  const collected = [];
  let annOffset = 0;
  let iter = 0;
  while (true) {
    const page = await call("get_annotations", {
      itemKey: docBulk.key,
      types: ["highlight"],
      mode: "preview",
      maxTokens: 600,
      limit: 50,
      offset: annOffset,
    });
    collected.push(...page.data.map((d) => d.id));
    for (const row of page.data) {
      assert.equal(hasLoneSurrogate(row.text || ""), false);
      assert.equal(hasLoneSurrogate(row.comment || ""), false);
    }
    iter++;
    if (!page.metadata.pagination.hasMore) break;
    assert.ok(page.metadata.pagination.nextOffset > annOffset);
    annOffset = page.metadata.pagination.nextOffset;
    assert.ok(iter < 60);
  }
  assert.equal(new Set(collected).size, 125, "budget pagination must not skip annotations permanently");

  // search_annotations with q matching > 100 annotations must see all 125
  const searched = await call("search_annotations", {
    q: "批注编号",
    types: ["highlight"],
    mode: "complete",
    limit: 200,
  });
  assert.equal(searched.metadata.pagination.total, 124);
});

test("get_item_details does not turn false getFilePath() into 'false'", async () => {
  const details = await call("get_item_details", {
    itemKey: docStates.key,
    mode: "complete",
  });
  const noPathAtt = details.attachments.find((a) => a.key === attNoPath.key);
  assert.ok(noPathAtt);
  assert.equal(noPathAtt.path, "");
});
