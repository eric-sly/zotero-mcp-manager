import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const { outputFiles } = await build({
  entryPoints: [
    fileURLToPath(new URL("../src/modules/requestReader.ts", import.meta.url)),
  ],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
});
const { readHttpRequest } = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].contents).toString("base64")
);
function source(chunks) {
  return {
    available: () => chunks[0]?.length || 0,
    readBytes(n) {
      const data = chunks[0].slice(0, n);
      chunks[0] = chunks[0].slice(n);
      if (!chunks[0]) chunks.shift();
      return data;
    },
  };
}
function frame(body) {
  const bytes = Buffer.from(body).toString("latin1");
  return (
    "POST /mcp HTTP/1.1\r\nContent-Length: " + bytes.length + "\r\n\r\n" + bytes
  );
}
test("UTF-8 body survives every split, including within emoji", async () => {
  const body = JSON.stringify({ q: "测试资料库 🌱 Αβ" });
  const msg = frame(body);
  for (let i = 1; i < msg.length; i++) {
    const r = await readHttpRequest(source([msg.slice(0, i), msg.slice(i)]));
    assert.equal(r.body, body);
  }
});
test("request body counts bytes across read buffers and stops at the frame boundary", async () => {
  const body = "😄文字".repeat(4000);
  assert.equal(
    (await readHttpRequest(source([frame(body) + frame("next")]))).body,
    body,
  );
});
test("invalid UTF-8 and oversize frames fail before dispatch", async () => {
  await assert.rejects(
    readHttpRequest(source([frame("a").slice(0, -1) + "\xff"])),
  );
  await assert.rejects(
    readHttpRequest(
      source(["POST /mcp HTTP/1.1\r\nContent-Length: 2000000\r\n\r\n"]),
    ),
  );
});
