import assert from "node:assert/strict";
import { test } from "node:test";
import { installRefusal } from "./gate.mjs";

const V = "0.4.0-rc.1";
const engines = (dsh) => ({ engines: { dsh } });

test("engines.dsh decides, prereleases included", () => {
  // dsh-whip-supervisor 0.3.0, then 0.3.1.
  assert.deepEqual(installRefusal(engines("^0.3.0-rc.2"), V), { "engines.dsh": "^0.3.0-rc.2" });
  assert.equal(installRefusal(engines(">=0.3.0-rc.2 <0.5.0-0"), V), null);
  assert.equal(installRefusal(engines("^0.3.0-rc.2"), "0.3.0-rc.4"), null);
});

test("engines.dsh wins over the peers, and is ignored before 0.2.1-alpha.4", () => {
  const pkg = { ...engines("^0.4.0-rc.1"), peerDependencies: { "@deepseek-ai/dsh-tools": "^0.2.0" } };
  assert.equal(installRefusal(pkg, V), null);
  assert.equal(installRefusal(pkg, "0.2.0"), null);
  assert.deepEqual(installRefusal(pkg, "0.1.7"), { "@deepseek-ai/dsh-tools": "^0.2.0" });
});

test("only dsh's own peers count, and workspace ranges mean this runtime", () => {
  assert.equal(installRefusal({ peerDependencies: { "@deepseek-ai/cordis": "^1.0.0", react: "^17" } }, V), null);
  assert.equal(installRefusal({ peerDependencies: { "@deepseek-ai/dsh-tools": "workspace:^" } }, V), null);
  assert.deepEqual(installRefusal(engines("workspace:^"), V), { "engines.dsh": "workspace:^" });
});

test("malformed manifests are refused, a manifest with no range is not", () => {
  assert.deepEqual(installRefusal({ engines: "dsh" }, V), { engines: "dsh" });
  assert.deepEqual(installRefusal({ dsh: { bundle: { platforms: ["windows"] } } }, V), { "dsh.bundle.platforms": ["windows"] });
  assert.equal(installRefusal({ name: "x" }, V), null);
  assert.equal(installRefusal(null, V), null);
});
