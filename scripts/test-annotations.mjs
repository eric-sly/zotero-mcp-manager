// Run with node --test scripts/test-annotations.mjs after npm ci.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// Use the real JSON-RPC dispatcher, services and formatter, with synthetic
// Zotero objects only. No live server, profile, filesystem data or network.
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
const server = new StreamableMCPServer();
const text = "A synthetic excerpt. ".repeat(60).slice(0, 1065) + " UniqueTail";
const comment = "独立评论，保留原样。\n".repeat(24);
const pdf = {
  key: "TESTPDF1",
  isPDFAttachment: () => true,
  getAnnotations: () => highlights,
};
const paper = { key: "TESTDOC1", getAttachments: () => [1] };
const highlight = {
  key: "TESTANN1",
  parentItem: pdf,
  isAnnotation: () => true,
  isNote: () => false,
  annotationType: "highlight",
  annotationText: text,
  annotationComment: comment,
  annotationColor: "#ffd400",
  annotationPageLabel: "012",
  getTags: () => [{ tag: "test" }],
  dateModified: "2026-01-01",
};
const highlights = [
  highlight,
  {
    ...highlight,
    key: "TESTANN2",
    annotationComment: "",
    annotationPageLabel: "ix",
  },
  { ...highlight, key: "TESTANN3", annotationText: "" },
  {
    ...highlight,
    key: "TESTANN4",
    annotationType: "image",
    annotationText: null,
    annotationComment: null,
  },
];
globalThis.ztoolkit = { log() {} };
globalThis.Zotero = {
  Libraries: { userLibraryID: 1 },
  Prefs: { get: () => undefined },
  Items: {
    getByLibraryAndKeyAsync: async (library, key) =>
      library !== 1
        ? null
        : key === paper.key
          ? paper
          : highlights.find((a) => a.key === key),
    get: (id) => (id === 1 ? pdf : null),
    getAsync: async (ids) => ids.map((i) => highlights[i]),
  },
  Search: class {
    addCondition() {}
    async search() {
      return highlights.map((_, i) => i);
    }
  },
};

async function call(name, args) {
  const response = await server.handleMCPRequest(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name,
        arguments: { types: ["highlight"], mode: "complete", ...args },
      },
    }),
  );
  const rpc = JSON.parse(response.body);
  assert.equal(rpc.error, undefined);
  return JSON.parse(rpc.result.content[0].text);
}

function verify(row) {
  assert.ok(row);
  assert.equal(row.id, highlight.key);
  assert.equal(row.itemKey, highlight.key);
  assert.equal(row.parentKey, pdf.key);
  assert.equal(row.content, comment);
  assert.equal(row.text?.length, 1076);
  assert.equal(row.text, text);
  assert.equal(row.comment, comment);
  assert.equal(row.page, 12);
  assert.equal(row.pageLabel, "012");
  assert.equal(row.color, highlight.annotationColor);
  assert.deepEqual(row.tags, ["test"]);
}

test("get_annotations keeps legacy content, exact text, comment and location", async () => {
  const { data } = await call("get_annotations", { itemKey: paper.key });
  verify(data.find((row) => row.id === highlight.key));
  const plain = data.find((row) => row.id === "TESTANN2");
  assert.equal(plain.comment, "");
  assert.equal(plain.content, text);
  assert.equal(plain.pageLabel, "ix");
  const onlyComment = data.find((row) => row.id === "TESTANN3");
  assert.equal(onlyComment.text, "");
  assert.equal(onlyComment.comment, comment);
});

test("single and batch keys use library-scoped lookup without a parent scan", async () => {
  for (const args of [
    { annotationId: highlight.key },
    { annotationIds: [highlight.key] },
  ]) {
    const { data } = await call("get_annotations", args);
    verify(data[0]);
    const other = await call("get_annotations", { ...args, libraryID: 2 });
    assert.deepEqual(other.data, []);
  }
});

test("search_annotations matches the original beyond preview when a comment exists", async () => {
  const { data } = await call("search_annotations", {
    itemKeys: [paper.key],
    q: "uniquetail",
  });
  verify(data.find((row) => row.id === highlight.key));
});

test("color-only search preserves text and multiline comment", async () => {
  const { data } = await call("search_annotations", { colors: ["yellow"] });
  verify(data.find((row) => row.id === highlight.key));
});

test("an image annotation remains addressable with both strings empty", async () => {
  const { data } = await call("get_annotations", {
    itemKey: paper.key,
    types: ["image"],
  });
  assert.equal(data.length, 1);
  assert.equal(data[0].itemKey, "TESTANN4");
  assert.equal(data[0].content, "");
  assert.equal(data[0].text, "");
  assert.equal(data[0].comment, "");
});

test("complete keeps pagination even with a low budget; legacy full still returns all", async () => {
  const args = { itemKey: paper.key, maxTokens: 10, limit: 1, offset: 1 };
  const { data, metadata } = await call("get_annotations", args);
  assert.equal(data.length, 1);
  verify(data[0]);
  assert.equal(metadata.pagination.nextOffset, 2);
  const full = await call("get_annotations", {
    ...args,
    mode: undefined,
    outputMode: "full",
  });
  assert.equal(full.data.length, 3);
  verify(full.data.find((row) => row.id === highlight.key));
});

test("preview and minimal flag truncated fields explicitly", async () => {
  for (const mode of ["preview", "minimal"]) {
    const { data } = await call("get_annotations", {
      itemKey: paper.key,
      mode,
    });
    const row = data.find((row) => row.id === highlight.key);
    assert.equal(row.truncated, true);
    assert.ok(
      row.text.length < text.length && row.comment.length < comment.length,
    );
    assert.equal(row.pageLabel, "012");
  }
});

test("strict item scope combines parents, excludes unrelated hits and paginates after deduplication", async () => {
  const old = Zotero.Items;
  const second = { ...highlight, key: "SECOND01", annotationText: text, annotationColor: "#ffd400" };
  const files = [highlight, second, { ...highlight, key: "OUTSIDE1" }].map((ann, i) => ({
    ...pdf, libraryID: 1, key: "PDF0000" + i, getAnnotations: () => [{ ...ann, libraryID: 1 }],
    isAttachment: () => true, isRegularItem: () => false, isNote: () => false,
  }));
  const parents = files.map((_, i) => ({
    libraryID: 1, key: "DOC0000" + i, isRegularItem: () => true,
    getNotes: () => [], getAttachments: () => [i],
  }));
  const note = { key: "NOTE0001", libraryID: 1, isRegularItem: () => false,
    isNote: () => true, isAttachment: () => false, getNote: () => "<p>UniqueTail</p>", getTags: () => [{ tag: "test" }] };
  const standalone = { ...files[2], key: "SOLOPDF1", getAnnotations: () =>
    Array.from({length: 211}, (_, i) => ({...highlight,libraryID:1,key:"MARK"+String(i).padStart(4,"0")})) };
  files.forEach((file,i)=>file.parentItem=parents[i]);
  const rows = [...parents, ...files, note, standalone, {...parents[0],deleted:true,key:"DELETED1"}];
  Zotero.Items = {
    getByLibraryAndKeyAsync: async (library, key) => rows.find(r => r.libraryID === library && r.key === key),
    get: i => files[i],
    getAsync: async i => Array.isArray(i) ? i.map(j => files[j]) : files[i],
  };
  try {
    const itemKeys = [parents[0].key, parents[1].key, parents[0].key, files[1].key];
    const strict = args => call("search_annotations", { itemKeys, itemScope: "strict", ...args });
    for (const filter of [{q:"uniquetail"}, {colors:["yellow"]}, {tags:["TEST"]}, {q:"uniquetail",tags:["test"],colors:["yellow"]}]) {
      const all = await strict(filter);
      assert.deepEqual(all.data.map(r => r.id), ["SECOND01","TESTANN1"]);
      assert.equal(all.metadata.pagination.total, 2);
      const pages = [];
      for (let offset=0;offset<2;offset++) {
        const page = await strict({...filter, itemKeys:[...itemKeys].reverse(), offset, limit:1});
        pages.push(...page.data.map(r => r.id));
        assert.equal(page.metadata.pagination.hasMore, offset === 0);
      }
      assert.deepEqual(pages,all.data.map(r=>r.id));
    }
    const narrow = await strict({ colors:["yellow"],itemKeys:[parents[1].key] });
    assert.deepEqual(narrow.data.map(r=>r.id),[second.key]);
    assert.equal(narrow.data[0].sourceItemKey,parents[1].key);
    assert.equal(narrow.data[0].parentKey,files[1].key);
    const tail = await strict({colors:["yellow"],itemKeys:[standalone.key],limit:50,offset:200});
    assert.equal(tail.metadata.pagination.total,211);
    assert.equal(tail.data.length,11);
    assert.equal(tail.data[0].sourceItemKey,standalone.key);
    const notes = await strict({tags:["test"],types:["note"],itemKeys:[note.key]});
    assert.deepEqual(notes.data.map(r=>r.id),[note.key]);
    for(const change of [{itemKeys:[]},{itemKeys:[""]},{itemKeys:"all"},{itemKeys:[parents[0].key,"unknown"]},
      {itemKeys:["DELETED1"]},{libraryID:2},{itemScope:"typo"},{colors:[]},{colors:[" "]},{colors:"yellow"}]) {
      const rpc = await server.processRequest({jsonrpc:"2.0",id:1,method:"tools/call",
        params:{name:"search_annotations",arguments:{itemScope:"strict",itemKeys,colors:["yellow"],...change}}});
      assert.equal(rpc.error?.code,-32603);
    }
  } finally { Zotero.Items=old; }
});
