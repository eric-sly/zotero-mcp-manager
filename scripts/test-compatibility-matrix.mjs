import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// Prior baseline had 36 tool rows; 2.2 raised it to 45 rows, and 2.3 adds the six research tool rows (51 total).
test("every tool has a parseable example and a separate boundary with assertions", async () => {
  const { outputFiles } = await build({
    entryPoints: [
      fileURLToPath(
        new URL("../src/modules/streamableMCPServer.ts", import.meta.url),
      ),
    ],
    format: "esm",
    bundle: true,
    platform: "node",
    write: false,
  });
  const { StreamableMCPServer } = await import(
    "data:text/javascript;base64," +
      Buffer.from(outputFiles[0].contents).toString("base64")
  );
  const tools = StreamableMCPServer.prototype.getToolDefinitions();
  const matrix = readFileSync(
    new URL("../docs/compatibility-matrix.md", import.meta.url),
    "utf8",
  );
  const rows = matrix.split(/\r?\n/).filter((line) => line.startsWith("| `"));
  assert.equal(rows.length, 51);
  assert.equal(rows.length, tools.length);
  for (const { name, inputSchema: schema } of tools) {
    const row = rows.find((line) => line.startsWith("| `" + name + "` |"));
    assert.ok(row, name);
    const [, , good, expected, bad, error] = row
      .split("|")
      .map((s) => s.trim());
    const args = JSON.parse(good.slice(1, -1));
    assert.notDeepEqual(args, JSON.parse(bad.slice(1, -1)), name);
    assert.ok(expected.length && error.length, name);
    const present = (k) => Object.hasOwn(args, k);
    for (const key of schema.required ?? [])
      assert.ok(present(key), name + "." + key);
    for (const group of schema.allOf ?? []) {
      if (!group.anyOf) continue;
      assert.ok(
        group.anyOf.some((rule) => rule.required.every(present)),
        name,
      );
    }
    for (const [key, value] of Object.entries(args)) {
      // direction is a historical pass-through, deliberately covered by the live suite.
      if (name === "search_library" && key === "direction") continue;
      const prop = schema.properties[key];
      assert.ok(prop, name + "." + key);
      assert.equal(
        Array.isArray(value) ? "array" : typeof value,
        prop.type === "integer" ? "number" : prop.type,
        name + "." + key,
      );
      if (prop.enum) assert.ok(prop.enum.includes(value), name + "." + key);
    }
  }
});
