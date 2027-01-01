import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (name) =>
  JSON.parse(readFileSync(new URL("../" + name, import.meta.url), "utf8"));

test("Manager and its stable update agree on Zotero 10 and 11 support", () => {
  const pkg = read("package.json");
  const manifest = read("addon/manifest.json");
  const update = read("update.json").addons[pkg.config.addonID].updates[0];
  const { strict_min_version, strict_max_version } = manifest.applications.zotero;
  assert.equal(strict_min_version, "6.999");
  assert.equal(strict_max_version, "11.99.99");
  assert.deepEqual(update.applications.zotero, { strict_min_version, strict_max_version });
  assert.equal(update.version, pkg.version);
  assert.ok(update.update_link.endsWith(`/${pkg.name}-${pkg.version}.xpi`));
});
