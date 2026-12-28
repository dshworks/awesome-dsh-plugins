// What dsh refuses to install, in one place. triage.mjs asks it about the
// manifest in a repo, npm-check.mjs about the manifest npm serves: the sites
// print the npm name when a row has one, so both have to pass.
//
// Needs `npm install` once: semver is the release dsh pins.

import semver from "semver";

// `@deepseek-ai/` is not one thing. `dsh-tools` is the harness; `cordis` is the
// DI container the harness happens to be built on and `schemastery` is a schema
// library, both published standalone and usable by anything. Depending on those
// proves you use a DeepSeek library, not that dsh loads you.
export const HARNESS_DEP = /^@deepseek-ai\/dsh(-|$)/;

// dsh's install gate, ported rather than approximated: `evaluatePluginCompatibility`
// in packages/boot/app-boot/src/plugin-compatibility.ts (0.1.7-rc.2), with the
// same semver. The listed rows spell their dsh peer ranges 597 different ways,
// `||` and hyphen ranges included, which is why this is the library and not a
// hand-rolled caret check. Same order as dsh: every entry's type is checked
// before the list is narrowed to dsh's own packages, and a peer that cannot be
// validated is refused rather than waved through. `workspace:^|~|*` mean "this
// runtime" to dsh, so they pass. Returns the refused peers, or null.
const WORKSPACE_RANGES = new Set(["workspace:^", "workspace:~", "workspace:*"]);

// From 0.2.1-alpha.4 (deepseek-harness 3de3a977e0) the gate reads an own
// `engines.dsh` first: when present, that range decides alone and the dsh peers
// are not read; a non-object `engines` or a non-string `engines.dsh` refuses
// the package; and unlike a peer, a `workspace:` engines range is unmet. The
// file is byte-identical from alpha.4 through 0.2.1-rc.2 (sha256 3aaddccc...).
// Older runtimes ignore `engines` entirely, so the rule follows the runtime the
// proof is stamped against, not the calendar. The refused record is keyed as
// dsh's own `requirements`: `engines.dsh`, or the peer names.
const ENGINES_SINCE = "0.2.1-alpha.4";

export function peerRefusal(pkg, runtime) {
  if (pkg && semver.gte(runtime, ENGINES_SINCE) && Object.hasOwn(pkg, "engines")) {
    const engines = pkg.engines;
    if (typeof engines !== "object" || engines === null || Array.isArray(engines)) return { engines };
    if (Object.hasOwn(engines, "dsh")) {
      const range = engines.dsh;
      if (typeof range === "string" && range.trim() !== ""
        && semver.satisfies(runtime, range, { includePrerelease: true })) return null;
      return { "engines.dsh": range };
    }
  }
  if (!pkg || !Object.hasOwn(pkg, "peerDependencies")) return null;
  const peers = pkg.peerDependencies;
  if (typeof peers !== "object" || peers === null || Array.isArray(peers)) return { peerDependencies: peers };
  const refused = {};
  for (const [name, range] of Object.entries(peers)) {
    if (typeof range !== "string") {
      refused[name] = range;
      continue;
    }
    if (!HARNESS_DEP.test(name)) continue;
    const requirement = WORKSPACE_RANGES.has(range) ? runtime : range;
    if (requirement.trim() === "" || !semver.satisfies(runtime, requirement, { includePrerelease: true })) {
      refused[name] = range;
    }
  }
  return Object.keys(refused).length ? refused : null;
}

// From 0.2.2-alpha.2 (deepseek-harness c7b6fba276) a bundle may declare
// `dsh.bundle.platforms`, a nonempty list of Node platform names; absent means
// every host. From 0.2.2-rc.2 (bundle-platform.ts 216b1db29e) a name may also
// be "wsl", which admits a Linux host that is WSL. `assertBundlePlatform` in
// packages/boot/app-boot/src/bundle-platform.ts (dsh-v0.2.2-rc.5) is ported
// here. A valid list that leaves the host out installs and stays inactive on
// that host only (plugin-manager operations.ts:570, "bundle activation
// rejected"), so a Windows-only bundle is a real plugin on Windows and is
// admitted: this registry stamps a dsh version, not a host, and a row has no
// field for one.
// A malformed list -- not an array, empty, or a name Node does not use, such
// as "windows" -- throws on every host: reconcile rethrows it, profile startup
// skips the bundle, selectBundle refuses it. That is a refusal, like a
// non-object `engines`.
const PLATFORMS_SINCE = "0.2.2-alpha.2";
export const WSL_SINCE = "0.2.2-rc.2";
const NODE_PLATFORMS = ["aix", "android", "darwin", "freebsd", "haiku", "linux", "openbsd", "sunos", "win32", "cygwin", "netbsd"];

export function platformRefusal(pkg, runtime) {
  const platforms = pkg?.dsh?.bundle?.platforms;
  if (platforms === undefined || semver.lt(runtime, PLATFORMS_SINCE)) return null;
  const wsl = semver.gte(runtime, WSL_SINCE);
  const valid = Array.isArray(platforms) && platforms.length > 0
    && platforms.every((p) => typeof p === "string" && (NODE_PLATFORMS.includes(p) || (wsl && p === "wsl")));
  return valid ? null : { "dsh.bundle.platforms": platforms };
}

/** Why dsh `runtime` would refuse this package.json, or null when it admits it. */
export function installRefusal(pkg, runtime) {
  return peerRefusal(pkg, runtime) ?? platformRefusal(pkg, runtime);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * The manifest npm serves as `latest`: `{ pkg }`, or `{ pkg: null, missing }`,
 * where `missing: false` means npm never answered, which is not a "no".
 */
export async function npmLatest(name) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(`https://registry.npmjs.org/${name}/latest`, {
        headers: { "user-agent": "awesome-dsh-plugins-gate" },
        signal: AbortSignal.timeout(15000),
      });
      if (res.ok) return { pkg: await res.json() };
      if (res.status === 404) return { pkg: null, missing: true };
      if (res.status !== 429 && res.status < 500) return { pkg: null, missing: false };
      await sleep(1500 * (attempt + 1));
    } catch {
      await sleep(800 * (attempt + 1));
    }
  }
  return { pkg: null, missing: false };
}
