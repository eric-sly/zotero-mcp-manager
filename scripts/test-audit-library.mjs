import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import Ajv from "ajv";

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("../src/modules/streamableMCPServer.ts", import.meta.url))],
  bundle: true, write: false, format: "esm", platform: "node",
});
const { StreamableMCPServer } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const server = StreamableMCPServer.prototype;
const schema = server.getToolDefinitions().find(t => t.name === "audit_library").inputSchema;
const validate = new Ajv({ logger: false }).compile(schema);
function setup(items = [], collections = []) {
  let reads = 0;
  globalThis.ztoolkit = { log() {}, logError() {} };
  globalThis.Zotero = Object.assign(function () {}, {
    Prefs: { get: () => false },
    Libraries: { userLibraryID: 1, get: id => [1, 2].includes(id) && {libraryID: id} },
    Groups: { getLibraryIDFromGroupID: id => id === 9 && 2 },
    Items: { getAll: async () => { reads++; return items; } },
    Collections: { getByLibrary: () => collections },
  });
  return () => reads;
}
const call = args => server.processRequest({
  jsonrpc: "2.0", id: 1, method: "tools/call",
  params: { name: "audit_library", arguments: args },
});
async function audit(args) {
  const r = await call(args);
  assert.equal(r.error, undefined, JSON.stringify(r.error));
  const result = JSON.parse(r.result.content[0].text);
  assert.equal(result.readOnly, true);
  assert.equal(result.executed, false);
  return result;
}
function note(id, patch = {}) {
  return Object.freeze({
    key: "NOTE000" + id, id, libraryID: 1, itemType: "note",
    dateAdded: "2026-01-01 00:00:00", dateModified: "2026-12-01 00:00:00",
    isRegularItem: () => false, isAttachment: () => false, isNote: () => true,
    isAnnotation: () => false, getCollections: () => [], getTags: () => [], ...patch,
  });
}
test("audit is the last legacy read tool before batch_task and accepts a callable Zotero environment", async () => {
  setup();
  const list = await server.processRequest({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  assert.equal(list.result.tools.length, 30);
  assert.equal(list.result.tools[23].name, "audit_library");
  assert.equal(list.result.tools[24].name, "batch_task");
  assert.deepEqual(
    list.result.tools.slice(25).map((t) => t.name),
    ["parse_resources", "papervault", "citation_keys", "handoff_candidates", "research_status"],
  );
  assert.equal(validate({}), true);
  assert.deepEqual((await audit({})).targets, []);
  assert.equal((await audit({libraryRef:"group/9"})).libraryID, 2);
});
test("audit validation rejects paths, writes, mixed scopes and invalid dates before reading", async () => {
  const reads = setup();
  for (const args of [{limit: 0}, {limit:201}, {offset:-1}, {offset:0.5}, {libraryID:0},
    {libraryRef:"group/0"}, {dateField:"title"}, {since:"yesterday"}, {hashDuplicates:1},
    {path:"PRIVATE"}, {execute:true}, {download:true}]) {
    assert.equal(validate(args), false);
    assert.equal((await call(args)).error.data.code, "invalid_request");
  }
  assert.equal((await call({since:"2026-02-30T00:00:00Z"})).error.data.code, "invalid_request");
  assert.equal((await call({libraryID:1,libraryRef:"group/9"})).error.data.code, "conflicting_library");
  assert.equal((await call({libraryID:3})).error.data.code, "unknown_library");
  assert.equal(reads(), 0);
});
test("audit pages keep stable keys, skip trash, and disambiguate collection keys", async () => {
  setup([note(2),note(1),note(3,{deleted:true})], [{key:"NOTE0001", id:4, libraryID:1, name:"PRIVATE"}]);
  const first=await audit({limit:2});
  const last=await audit({limit:2,offset:first.pagination.nextOffset});
  assert.deepEqual(first.targets.map(t=>t.key), ["NOTE0001","NOTE0002"]);
  assert.equal(first.pagination.total,3);
  assert.deepEqual(last.targets,[{kind:"collection",key:"NOTE0001"}]);
  assert.equal(last.pagination.nextOffset,null);
  assert.ok(last.findings.length);
  assert.ok(last.findings.every(f=>f.kind==="collection" && f.libraryID===1 && f.code && f.suggestion && f.evidence));
  assert.ok(!JSON.stringify(last).includes("PRIVATE"));
});
test("audit increments are inclusive, compare UTC and conservatively include unknown timestamps", async () => {
  setup([note(1),note(2,{dateAdded:null}),note(3,{dateAdded:"2026-12-01 00:00:00",parentID:1})]);
  const since="2026-12-01T00:00:00Z";
  assert.equal((await audit({since})).pagination.total,3);
  assert.equal((await audit({since,dateField:"dateAdded"})).pagination.total,3);
  assert.deepEqual((await audit({since:"2026-12-01T00:00:00.001Z",dateField:"dateAdded"})).targets.map(t=>t.key),["NOTE0002"]);
});
test("audit rejects cross-library or repeated identities and hides native exceptions", async () => {
  for(const entries of [[note(1,{libraryID:2})],[note(1),note(1)],[note(2,{loadAllData(){throw Error("PRIVATE");}})]]){
    setup(entries);
    const response=await call({});
    assert.equal(response.error.data.code,"audit_failed");
    assert.ok(!JSON.stringify(response).includes("PRIVATE"));
  }
});

function markdownFixture(body, {parsed=true, marked=true, absent=false, link=false}={}) {
  const parent=note(1,{itemType:"journalArticle",isNote:()=>false,isRegularItem:()=>true,
    getTags:()=>parsed?[{tag:"#MinerU-Parsed"}]:[]});
  const attachment=note(2,{itemType:"attachment", parentID:1, parentKey:parent.key,
    isNote:()=>false,isAttachment:()=>true, isStoredFileAttachment:()=>true,
    attachmentFilename:"full.md",attachmentContentType:"text/markdown",
    getTags:()=>marked?[{tag:"#MinerU-Parse"}]:[]});
  setup([parent,attachment]);
  const root = "/local/storage/NOTE0002";
  const touched=[];
  const directory = {
    leafName:attachment.key, path:root, isSymlink:()=>false, exists:()=>true,
    parent:{path:"/local/storage",isSymlink:()=>false},
    directoryEntries:{hasMoreElements:()=>false},
    clone:()=>({
      path:root,
      append(part){this.path+="/"+part;touched.push(this.path);},
      isSymlink(){return link && this.path.endsWith("/images");},
      isFile:()=>true,isDirectory:()=>true,isReadable:()=>true,fileSize:15,
      exists(){return !absent && !this.path.endsWith("/missing.jpg");},
    }),
  };
  Object.assign(globalThis.Zotero,{Attachments:{getStorageDirectory:()=>directory},getStorageDirectory:()=>directory.parent});
  globalThis.IOUtils={read:async path=>{
    assert.equal(path,root+"/full.md");
    return new TextEncoder().encode(body);
  }};
  return touched;
}

test("MinerU needs actual body, tags and verifiable images, with no outside reads",async()=>{
  for (const [body,options,expected] of [
    ["PRIVATE ![](images/a.png)",{},"verified"],
    ["PRIVATE ![](images/missing.jpg)",{},"missing_image"],
    ["PRIVATE <img src='missing.jpg'>",{},"missing_image"],
    ["PRIVATE ![a][b]\n[b]: images/missing.jpg",{},"missing_image"],
    ["![](images/a.png)",{},"missing_body"],
    ["PRIVATE",{absent:true},"missing_body"],
    ["PRIVATE",{marked:false},"unknown_source"],
    ["PRIVATE",{parsed:false},"unknown_source"],
    ["PRIVATE ![](images/a.png)",{link:true},"unknown_source"],
    ["PRIVATE ![](%2E%2E/secret)",{},"unknown_source"],
    ["PRIVATE ![](https://example.invalid/private)",{},"unknown_source"],
  ]) {
    const touched=markdownFixture(body,options);
    const result=await audit({});
    assert.ok(result.findings.some(f=>f.key==="NOTE0001" && f.code==="mineru_"+expected),expected);
    assert.ok(!JSON.stringify(result).includes("PRIVATE"));
    assert.ok(touched.every(path=>path.startsWith("/local/storage/NOTE0002/") && !/secret|https:|\.\./.test(path)));
    if(options.link)assert.ok(!touched.some(path=>path.endsWith("a.png")));
  }
});
test("untagged and label-only papers remain distinguishable without a Markdown attachment",async()=>{
  for(const tagged of [false,true]){
    setup([note(1,{itemType:"journalArticle",isRegularItem:()=>true,isNote:()=>false,
      getTags:()=>tagged?[{tag:"#MinerU-Parsed"}]:[]})]);
    assert.equal((await audit({})).counts[tagged?"mineru_label_only":"mineru_unparsed"],1);
  }
});

test("audit multi-page DB snapshot reuse skips non-selected loads while Notifier events invalidate cache", async () => {
  const observers = [];
  let loadCalls = 0;
  let tagRevision = 1;
  const makeReg = (id, key, doi) => {
    const row = {
      key, id, libraryID: 1, itemType: "journalArticle",
      version: 1, dateAdded: "2026-01-01 00:00:00", dateModified: "2026-12-01 00:00:00",
      isRegularItem: () => true, isAttachment: () => false, isNote: () => false, isAnnotation: () => false,
      getField: (f) => (f === "title" ? (id <= 2 ? "Shared Duplicate Paper Title" : "Unique Paper Title") : f === "date" ? "2026-01-01" : f === "DOI" ? doi : ""),
      getCreatorsJSON: () => [{ creatorType: "author", firstName: "Ada", lastName: "Lovelace" }],
      getCollections: () => [],
      getTags: () => (id === 3 && tagRevision > 1 ? [{ tag: "#MinerU-Parsed", type: 0 }] : []),
      loadAllData: async () => { loadCalls++; },
    };
    return row;
  };
  const items = [
    makeReg(1, "ITEM0001", "10.1000/dup"),
    makeReg(2, "ITEM0002", "10.1000/dup"),
    makeReg(3, "ITEM0003", "10.1000/uniq"),
  ];
  const cols = [{ key: "COL00001", id: 10, libraryID: 1, version: 1, name: "EmptyTopic", parentKey: null }];
  setup(items, cols);
  globalThis.Zotero.ItemTypes = { getID: (t) => (t === "journalArticle" ? 2 : 0) };
  globalThis.Zotero.ItemFields = { getID: () => 1, isValidForType: () => true };
  globalThis.Zotero.Notifier = {
    registerObserver(obs) { observers.push(obs); return "obs-1"; },
  };

  const p0 = await audit({ offset: 0, limit: 2 });
  assert.equal(p0.targets.length, 2);
  assert.equal(loadCalls, 3);
  assert.ok(p0.findings.some((f) => f.key === "ITEM0001" && f.code === "metadata_duplicate_doi_candidate"));

  loadCalls = 0;
  const p1 = await audit({ offset: 2, limit: 2 });
  assert.equal(p1.targets.length, 2);
  // Cached page 1 only calls loadAllData for selected ITEM0003 (1 call, not 3), and still finds empty collection.
  assert.equal(loadCalls, 1);
  assert.ok(p1.findings.some((f) => f.key === "COL00001" && f.code === "empty_collection"));
  assert.ok(p1.findings.some((f) => f.key === "ITEM0003" && f.code === "mineru_unparsed"));

  // Notifier event invalidates DB audit cache immediately
  tagRevision = 2;
  for (const obs of observers) obs.notify("modify", "item-tag", [3]);
  loadCalls = 0;
  const p1After = await audit({ offset: 2, limit: 2 });
  assert.ok(p1After.findings.some((f) => f.key === "ITEM0003" && f.code === "mineru_label_only"));
});
