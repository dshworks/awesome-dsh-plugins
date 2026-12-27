#!/usr/bin/env node
// Stage 2 of the pipeline. discover.mjs finds repositories; this decides them.
//
// For every queued candidate it tries to PROVE a dsh install path by reading
// the repo's own files, and records where the proof was found. A candidate
// that can be proven becomes a registry entry carrying its `evidence`; one
// that cannot becomes a dated rejection with a recheck date; one that needs a
// human keeps its place in the queue.
//
// Why this exists as a committed script: the registry's first 2,700 entries
// were triaged by an agent running throwaway scripts, so the most valuable
// step in the pipeline — the one that decides what the registry means — was
// the only step nobody could re-run, review, or correct. Discovery is capped
// at 400/run for a queue nothing could drain. Both are fixed by making the
// judgement reproducible.
//
// What "proven" means here is narrow and stated in the evidence string: this
// file was fetched from the repo's default branch and it carries this key.
// It is not "we installed it and it worked" — dsh has no resolver to ask —
// but it is a claim a reader can click and check, which `status: verified`
// alone never was.
//
// Usage:
//   node scripts/triage.mjs                drain data/candidates.json
//   node scripts/triage.mjs --dry-run      decide everything, write nothing
//   node scripts/triage.mjs --prove        re-prove entries already listed
//   node scripts/triage.mjs --prove --evidence=@deepseek-ai/cordis
//                                          re-prove only rows whose receipt matches
//   node scripts/triage.mjs --prove --repo=owner/a,owner/b
//                                          re-prove only these repos' rows
//   node scripts/triage.mjs --redescribe   re-derive descriptions the gates refuse,
//                                          and re-cut ones the old clip cut mid-clause
//   node scripts/triage.mjs --limit 50     stop after 50 repos
//   node scripts/triage.mjs --report f.json  write the full per-repo trace
//
// Env: GITHUB_TOKEN (required for the deep pass; raw file reads need no token)
// Needs `npm install` once: the peer gate uses the semver release dsh pins.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import semver from "semver";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TODAY = new Date().toISOString().slice(0, 10);
const TOKEN = process.env.GITHUB_TOKEN ?? "";

const argv = process.argv.slice(2);
const has = (flag) => argv.includes(flag);
// Both spellings. `--evidence=@deepseek-ai/cordis` used to parse as an unknown
// token and silently fall back, which turned a 421-row targeted pass into a
// 13,376-row one that re-dated the whole registry. An option that quietly
// means something else than it says is worse than one that errors.
const opt = (flag, fallback) => {
  const inline = argv.find((a) => a.startsWith(`${flag}=`));
  if (inline) return inline.slice(flag.length + 1) || fallback;
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const DRY = has("--dry-run");
const PROVE = has("--prove");
const REDESCRIBE = has("--redescribe");
const LIMIT = Number(opt("--limit", Infinity));
// A rule change usually invalidates a nameable slice of the registry, not all
// of it. Re-proving 13k rows to fix 421 wastes an hour and re-dates rows the
// change never touched, so --prove can be pointed at the receipts in question.
const EVIDENCE_FILTER = opt("--evidence", null);
// A contributor asking for one row to be re-checked should not cost a pass
// over 20k rows, and should not re-date any other row either.
const REPO_FILTER = opt("--repo", null)?.split(",").map((r) => r.trim().toLowerCase()).filter(Boolean) ?? null;
const REPORT = opt("--report", null);

// A rejection for absence of evidence is a snapshot, not a verdict: the repo
// may ship its manifest next week. Three weeks is long enough that a re-sweep
// is not a treadmill and short enough that a late publisher is not buried.
const RECHECK_DAYS = 21;
// raw.githubusercontent has no published quota, so the ceiling here is
// politeness, not a limit. 12 in flight drains 6k repos in ~10 minutes.
const CONCURRENCY = 12;
// The dsh version entries are verified against. Bump when dsh ships and the
// prover has been re-checked against it — not automatically, or the field
// starts asserting compatibility nobody looked at.
//
// Re-checked against 0.1.1-rc.2 (npm `latest` since 2026-08-21) before this
// bump, by diffing the harness tree tag-to-tag rather than trusting the
// release notes:
//
//   apps/cli/src/plugin.ts            byte-identical to rc.8
//   packages/boot/app-boot/src/profile.ts   byte-identical to rc.8
//
// Those two files are the whole `dsh.bundle.patch` install path, and they did
// not move. packages/client/modules/src/index.ts did change, but only in how
// it wires the boot-manifest injection internally; the key it reads is still
// `pkg.dsh?.client`. packages/skill/skill-filesystem/src/ is unchanged, so
// the SKILL.md frontmatter contract this prover ports is still the loader's.
//
// The version this stamps is a claim about *the install-path contract*, not
// about having booted the harness -- so it may only move when that contract
// has been re-read at the new version, which is what the diff above is.
// 2026-08-28: `dsh-v0.1.2-alpha.1` was tagged in the harness repo at 00:57
// +0800 and is NOT on npm -- `@deepseek-ai/dsh` still resolves both `latest`
// and `next` to 0.1.1-rc.2. This constant tracks what a reader would actually
// install, so it does not move for a tag nobody can `npm i`.
//
// It is worth knowing what is coming, though, because it lands on exactly the
// file this registry's evidence depends on. Diffed rc.2 -> 0.1.2-alpha.1:
//
//   packages/boot/app-boot/src/profile.ts   +497/-56   <- half the bundle path
//   apps/cli/src/plugin.ts                  +6/-1      <- PROFILE_TEMPLATES now
//                                                         carries {bundles,
//                                                         patchReload}
//   packages/skill/skill-filesystem/...     +1/-1      <- a comment; the
//                                                         default providerName
//                                                         is documented as
//                                                         `filesystem`, was
//                                                         `local`
//
// 6,421 files and 25 new packages in total. Re-read profile.ts before this
// constant moves; a bump without that is the thing this comment exists to
// prevent.
//
// 2026-09-18: re-read at 0.1.5-rc.2 (npm `latest` since 2026-09-10), tag to
// tag against 0.1.1-rc.2, before moving:
//
//   packages/boot/app-boot/src/profile.ts   +621 lines, but the bundle path is
//     the same code: `dsh.profile.bundles` -> resolveBundleDir ->
//     `dsh.bundle.patch` joined to the package dir, throw when absent. New:
//     an optional `dsh.profile.patchReload` ("live" | "startup"), which is a
//     PROFILE field, not something a plugin declares or this prover reads.
//   apps/cli/src/plugin.ts                  +6/-1, the template shape above
//   packages/client/modules/src/index.ts    rewritten around it, still reads
//     `pkg.dsh.client` (platform/inject/external/immediately) and still needs
//     a "./client" export
//   packages/skill/                         source: an import move and one
//     comment; the frontmatter contract is unchanged
//
// So rows proven from here on carry the version a reader actually installs.
//
// 2026-09-29: re-read at 0.1.7-rc.2 (npm `latest` since 2026-09-24), tag to
// tag against 0.1.5-rc.2. The install path held. Something new stands in
// front of it, and the prover had to learn it before this constant could move.
//
//   packages/boot/app-boot/src/profile.ts   768 lines of churn, same bundle
//     path: `dsh.profile.bundles` -> resolveBundleDir -> `dsh.bundle`, and a
//     package without `dsh.bundle` is still refused (:671). `patch` may now be
//     one file or an ordered list (bundlePatchFiles, :58); both are a
//     `dsh.bundle`, which is all this prover cites. A bundle that fails to
//     load is now skipped and reported rather than fatal (:680).
//   apps/cli/src/plugin.ts                  the pnpm forwarder and the bundle
//     reconcile moved into @deepseek-ai/dsh-plugin-manager, which still keys a
//     bundle on `dsh.bundle.patch` (operations.ts:77). The CLI kept only the
//     new allow-version / revoke-version / version-exemptions commands.
//   packages/client/modules/src/index.ts    still reads `pkg.dsh.client`
//     (:836) and still needs an `exports["./client"]` (:197, :847).
//   packages/skill/skill-filesystem/src/    frontmatter refusals unchanged
//     (:811 on), flat `<name>.md` lane unchanged (:730). New: files are read
//     through realpath (:853), which changes the reported path, not the rule.
//
// The new thing is a peer-compatibility gate, added in 0.1.7-rc.1
// (2c67633990, packages/boot/app-boot/src/plugin-compatibility.ts). Every
// `@deepseek-ai/dsh` or `@deepseek-ai/dsh-*` entry in a package's own
// peerDependencies must satisfy the running version under
// `semver.satisfies(runtime, range, { includePrerelease: true })` (:77). A miss
// refuses `dsh plugin add` before pnpm runs ("installation rejected ...
// nothing was installed", plugin-manager/src/operations.ts:351), rolls back an
// install whose bundle components miss (:504), and disables the row at profile
// startup (compatibility-preflight.ts:115, profile.ts:674) unless the user
// grants an exact-version exemption with `dsh plugin allow-version`. `engines`
// is typed in dsh-package-manifest and enforced by nothing.
//
// So from 0.1.7-rc.1 on, "proven install path" and "installs on this version"
// are two facts, and this constant used to stamp the second on the strength of
// the first. `peerRefusal()` below ports the gate with the semver release the
// harness pins (7.8.5); a proof dsh would refuse is rejected with a recheck
// date in the drain, and left un-restamped by --prove.
//
// Not stamped: 0.2.0-rc.1 (npm `next` since 2026-09-28). Its gate files are
// identical to 0.1.7-rc.2 and profile.ts gains one line (a shipped optional
// bundle), so the contract is the same. What moves is which ranges miss: a
// caret on 0.x stops at the minor, so `^0.1.x` excludes 0.2.0-rc.1. Measured
// 2026-09-29 off each listed row's own package.json: 6,824 rows declare dsh
// peers; 0.1.7-rc.2 refuses 682 of them, 0.2.0-rc.1 would refuse 3,534. That is
// the re-verification queue waiting for the day `latest` moves, and the reason
// this constant tracks `latest` rather than `next`.
//
// 2026-09-30: stamped 0.2.0-rc.2 (npm `latest` since 2026-09-29). Tag to tag
// against 0.2.0-rc.1, every file cited above is byte-identical:
// plugin-compatibility.ts, compatibility-preflight.ts, profile.ts,
// plugin-manager/src/operations.ts, client/modules, skill-filesystem. Only
// apps/cli/src/plugin.ts moved, and only to refuse `--profile desktop` until
// the desktop app has initialised that profile. The contract is the same; the
// ranges that miss are the `^0.1.x` ones counted above.
//
// 2026-10-19: stamped 0.2.1-rc.2 (npm `latest` since 2026-10-19, packument
// modified 06:29:58Z). The gate moved at 0.2.1-alpha.4 and peerRefusal() has
// ported it since 2026-10-17: `engines.dsh` decides alone when declared.
// plugin-compatibility.ts at dsh-v0.2.1-rc.2 is the file mirrored there
// (sha256 3aaddccc...). plugin-manager still refuses a package without
// `dsh.bundle` (index.ts:623), the client roster still reads `dsh.client`,
// profile-plugins.ts is byte-identical, and skill-filesystem changed only how
// it resolves the agents home. As on 2026-09-30, rows proven before today are
// not re-dated.
//
// 2026-11-02: stamped 0.2.1-rc.5 (npm `latest` and `next` since 2026-10-29,
// published 14:15Z, tag dsh-v0.2.1-rc.5 b830ec950f). rc.5 is rc.3 plus 13 UI
// and ACP commits. Tag to tag against rc.2, plugin-compatibility.ts (sha256
// 3aaddccc78...), plugin-manager src/index.ts (11f14c5787...) and
// operations.ts (f72e7e6933...) are byte-identical, no first-party patch layer
// was added or removed, and packages/boot, packages/host and skill-filesystem
// moved only their package.json version strings. Rows proven before today are
// not re-dated; rejections the rc.2 gate wrote are re-decided, since they were
// a verdict on the version, not the repo.
//
// 2026-11-07: stamped 0.2.2-rc.1 (npm `latest` and `next` since 2026-11-04
// 09:20Z, tag dsh-v0.2.2-rc.1 66491b05e3). It is cut from the 0.2.2 line, so
// rc.5 -> rc.1 is 2,623 commits; re-read tag to tag:
//   plugin-compatibility.ts and compatibility-preflight.ts: byte-identical
//     (2e4ca5736a, ae10be63e1), so peerRefusal() stands as written.
//   plugin-manager src/index.ts and operations.ts: a package without
//     `dsh.bundle` is still refused (index.ts:635, :736, :1174) and installed
//     only as a plain dependency (operations.ts:104). New: a bundle-platform
//     gate, ported as platformRefusal() below.
//   client/modules still reads `dsh.client` and needs `exports["./client"]`
//     (:206, :908); profile-plugins.ts still reads `dsh.profile`;
//     skill/skill is byte-identical and skill-filesystem changed only how a
//     failed skill root is reported, so the frontmatter contract holds.
//   Four first-party patch layers were added (DSH_FIRST_PARTY_PATCHES).
// Rows proven before today are not re-dated.
//
// 2026-12-07: stamped 0.2.2-rc.5 (npm `latest` and `next`, published
// 2026-11-18, tag dsh-v0.2.2-rc.5 9c2670d3bc). Tag to tag against rc.1,
// everything on the install path moved at rc.2 or not at all:
//   plugin-compatibility.ts, compatibility-preflight.ts, profile.ts,
//     profile-plugins.ts, client/modules, skill/skill and skill-filesystem:
//     byte-identical, so peerRefusal() and the skill rule stand.
//   bundle-platform.ts: `dsh.bundle.platforms` also accepts "wsl"; ported in
//     platformRefusal() below.
//   plugin-manager: updates learned Git-pinned copies, an update's install
//     must be the package and version it asked for, and a non-boolean
//     `dsh.bundle.listedByDefault` became a listing diagnostic instead of a
//     load error. A first install is decided as before: no `dsh.bundle`, no
//     bundle (index.ts:1085, operations.ts:109).
//   One first-party patch layer added (deepseek-chat-import); agent-team-
//     profile left the tree and stays listed, as schedule-bundle did.
// Rows proven before today are not re-dated; rejections the rc.1 gate wrote
// are re-decided.
//
// 2026-12-19: stamped 0.3.0-rc.4 (npm `latest` and `next`, published
// 2026-12-17T12:17Z, tag dsh-v0.3.0-rc.4 22a53e17f6). rc.5 is an ancestor;
// 5,170 commits. Tag to tag:
//   plugin-compatibility.ts and profile-plugins.ts: byte-identical
//     (2e4ca5736a, 268d000f5a), so peerRefusal() stands as written.
//   bundle-platform.ts: the error object keeps the platform list; the rule
//     is unchanged, so platformRefusal() stands.
//   compatibility-preflight.ts: an Include's file is resolved and parsed by
//     shared helpers; same verdicts.
//   profile.ts: the bundle path is unchanged. New: a profile that selected
//     the retired @deepseek-ai/dsh-cua-bundle is migrated at load, and a row a
//     bundle inserts resolves from that bundle's directory.
//   plugin-manager: operations.ts and install-spec.ts byte-identical; index.ts
//     changed listing, metadata and update approval, not a first install.
//   client/modules still reads `dsh.client` and `exports["./client"]`; skill
//     discovery moved into skill-filesystem/src/discover.ts with the same
//     directory and flat-file lanes and the same frontmatter refusals.
//   22 first-party patch layers added to DSH_FIRST_PARTY_PATCHES.
// 0.3.0-rc.4 is past every `^0.2.x` and `<0.3.0-0` range. Measured on the
// cited package.json of all 44,890 listed rows at HEAD: rc.4 refuses 3,507
// that rc.5 admitted (2,113 on engines.dsh, 1,394 on peers) and admits 1,448
// that rc.5 refused. A range written `<0.3.0` still admits 0.3.0-rc.4 under
// includePrerelease, as dsh's gate reads it. Rows proven before today are not
// re-dated; rejections the rc.5 gate wrote are re-decided.
//
// 2026-12-27: stamped 0.4.0-rc.1 (published 2026-12-26T16:31Z, npm `latest`
// since 2026-12-27, tag dsh-v0.4.0-rc.1 a27af8b272). rc.4 is an ancestor;
// 1,132 commits. Tag to tag:
//   plugin-compatibility.ts, bundle-platform.ts, compatibility-preflight.ts,
//     profile-plugins.ts, install-spec.ts, package-manifest types.ts and
//     skill-filesystem discover.ts: byte-identical, so peerRefusal(),
//     platformRefusal() and the skill rule stand as written.
//   profile.ts and operations.ts: a profile template is looked up with
//     Object.hasOwn; the bundle path is unchanged.
//   client/modules still reads `dsh.client` and `exports["./client"]`.
//   No first-party patch layer added; ralph-bundle left the tree and stays
//     listed, as schedule-bundle did.
// 0.4.0-rc.1 is past every `^0.3.x` and `<0.4.0-0` range. A range written
// `<0.4.0` still admits it under includePrerelease, as dsh's gate reads it.
// Rows proven before today are not re-dated.
const DSH_VERSION = process.env.DSH_VERSION ?? "0.4.0-rc.1";
if (!semver.valid(DSH_VERSION)) throw new Error(`DSH_VERSION ${JSON.stringify(DSH_VERSION)} is not a semantic version`);

const read = (rel) => JSON.parse(readFileSync(join(ROOT, rel), "utf8"));
const write = (rel, value) => writeFileSync(join(ROOT, rel), `${JSON.stringify(value, null, 2)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const addDays = (iso, n) => new Date(Date.parse(iso) + n * 86400000).toISOString().slice(0, 10);

// --- fetchers ---------------------------------------------------------------

// Files come off raw.githubusercontent, which costs no GitHub API budget at
// all. That is the whole reason a full-ecosystem pass is affordable: the API
// would allow 5,000 reads an hour, and this pass wants tens of thousands.
// "Not there" and "could not read it" both return null, and only the first is
// evidence. On 2026-12-25 GitHub answered 503 for one listed skill, and --prove
// moved the row to a sibling skill it could read. A repo with an unread file is
// recorded here, and nothing that rests on an absence is written for it.
const unread = new Set();
async function raw(repo, path) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await fetch(`https://raw.githubusercontent.com/${repo}/HEAD/${path}`, {
        headers: { "user-agent": "awesome-dsh-plugins-triage" },
        signal: AbortSignal.timeout(15000),
      });
      if (res.status === 404) return null;
      if (res.status === 429 || res.status >= 500) {
        await sleep(1500 * (attempt + 1));
        continue;
      }
      if (!res.ok) return null;
      const text = await res.text();
      return text.length > 400000 ? text.slice(0, 400000) : text;
    } catch {
      await sleep(800 * (attempt + 1));
    }
  }
  unread.add(repo.toLowerCase());
  return null;
}

let apiCalls = 0;
async function gh(path) {
  for (let attempt = 0; attempt < 5; attempt++) {
    let res;
    try {
      res = await fetch(`https://api.github.com${path}`, {
        headers: {
          accept: "application/vnd.github+json",
          "user-agent": "awesome-dsh-plugins-triage",
          ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}),
        },
        signal: AbortSignal.timeout(25000),
      });
      apiCalls += 1;
    } catch {
      await sleep(1500 * (attempt + 1));
      continue;
    }
    if (res.status === 404) return { __missing: true };
    if (res.status === 403 || res.status === 429) {
      const reset = Number(res.headers.get("x-ratelimit-reset") ?? 0) * 1000;
      await sleep(Math.min(Math.max(5000, reset - Date.now() + 2000), 65000));
      continue;
    }
    if (!res.ok) return null;
    // The timeout covers the body too. A big recursive tree still streaming at
    // 25 s rejected here, outside the try, and on 2026-11-03 that ended a
    // 1,787-repo drain at repo 300 with nothing written.
    try {
      return await res.json();
    } catch {
      await sleep(1500 * (attempt + 1));
    }
  }
  return null;
}

// Repo blurbs for many rows at once: 100 per GraphQL request instead of one
// REST call each, so a pass over thousands of rows leaves the hourly REST
// budget to the drain. A batch that will not answer just leaves its repos out.
async function blurbs(repos) {
  const out = new Map();
  for (let i = 0; i < repos.length; i += 100) {
    const batch = repos.slice(i, i + 100);
    const fields = batch.map((slug, j) => {
      const [owner, name] = slug.split("/");
      return `r${j}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { description }`;
    }).join("\n");
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch("https://api.github.com/graphql", {
          method: "POST",
          headers: { "user-agent": "awesome-dsh-plugins-triage", authorization: `Bearer ${TOKEN}` },
          body: JSON.stringify({ query: `query {\n${fields}\n}` }),
          signal: AbortSignal.timeout(30000),
        });
        // A repo that 404s comes back as a null alias next to an `errors`
        // entry; the rest of the batch is still good.
        const data = res.ok ? (await res.json()).data : null;
        if (!data) { await sleep(2000 * (attempt + 1)); continue; }
        batch.forEach((slug, j) => { if (data[`r${j}`]) out.set(slug, data[`r${j}`].description); });
        break;
      } catch {
        await sleep(2000 * (attempt + 1));
      }
    }
  }
  return out;
}

// --- the prover -------------------------------------------------------------

// Everything dsh will actually load, in the order the evidence is worth. A
// root manifest is the strongest claim a repo can make about itself; a
// stylesheet full of `--dsw-*` overrides is the weakest thing still real.
const SKIP_PATH = /(^|\/)(node_modules|dist|build|out|vendor|\.git|coverage|fixtures?|examples?|tests?|__tests__)\//;
// dsh's own patch layers, read off the dsh-v0.2.0-rc.2 tree (test fixtures
// left out; SKIP_PATH drops those already), plus the nine that
// dsh-v0.2.1-rc.2 added (2026-10-19), the four dsh-v0.2.2-rc.1 added
// (cua, forge, liveshare, personalized-recommendations; 2026-11-07), the one
// dsh-v0.2.2-rc.5 added (deepseek-chat-import; 2026-12-07) and the 22 that
// appear in any tag from dsh-v0.2.3-alpha.1 to dsh-v0.3.0-rc.4 (2026-12-19:
// the connectors, desktop-host, sdk-preset, cua-mcp at both of its homes, and
// eleven experimental layers). The two
// under packages/preset/agent-preset/skills/.../templates/ are templates for
// authors to copy, like the fixtures, and stay out. schedule-bundle is gone from 0.2.1 and
// stays listed: forks of the older tree still carry it, as they carry
// agent-team-profile, gone from 0.2.2-rc.2, and cua-bundle, deepseek-chat-import,
// personalized-recommendations, client-ui-environment and client-ui-rewind,
// all gone by 0.3.0-rc.4. `vendoredFrom` taught the
// package.json lane that a copy of dsh's file is dsh's proof, not the
// copier's. The deep lanes never learned it: a fork of dsh carries
// `packages/bundle/base/cordis.patch.yml`, the patch lane took the first patch
// in the tree, and the fork was listed as a plugin of dsh. Measured 2026-10-05:
// 83 listed rows had a receipt like that, 76 at the tree root and 7 under a
// subdirectory (`harness/`, `kernel/deepseek-harness/`, `overlay/`). Where one
// of these sits in a tree, the prefix it sits under is a copy of dsh, and
// nothing in that copy's top-level directories proves anything about this
// repo. `python/sdk-runtime/package.json` is the one that showed it: dsh's own
// Python SDK depends on `@deepseek-ai/dsh-acp`, so 70 forks re-proved on it
// once the patch was out of the way.
const DSH_TOP_DIRS = [".agents", ".claude", ".github", "apps", "benchmarks", "docs", "native",
  "packages", "patches", "python", "scripts", "snapshots", "vendor", "website"];
const DSH_FIRST_PARTY_PATCHES = [
  "apps/cli/src/sdk-source.cordis.patch.yml",
  "apps/desktop-host/cordis.patch.yml",
  "packages/bundle/acp-app/cordis.patch.yml",
  "packages/bundle/base/cordis.patch.yml",
  "packages/bundle/headless/cordis.patch.yml",
  "packages/bundle/sdk-app/cordis.patch.yml",
  "packages/bundle/sdk-minimal/cordis.patch.yml",
  "packages/bundle/sdk-preset/cordis.patch.yml",
  "packages/bundle/sdk-preset/presets/cordis.patch.yml",
  "packages/bundle/web-app/cordis.patch.yml",
  "packages/bundle/web-app/presets/cordis.patch.yml",
  "packages/computer-use/cua-mcp/cordis.patch.yml",
  "packages/connector/dingtalk/cordis.patch.yml",
  "packages/connector/feishu/cordis.patch.yml",
  "packages/connector/linear/cordis.patch.yml",
  "packages/connector/notion/cordis.patch.yml",
  "packages/connector/tencent-docs/cordis.patch.yml",
  "packages/connector/tencent-meeting/cordis.patch.yml",
  "packages/connector/wecom/cordis.patch.yml",
  "packages/experimental/agent-team-profile/cordis.patch.yml",
  "packages/experimental/auto-review/cordis.patch.yml",
  "packages/experimental/badge-skill-bundle/cordis.patch.yml",
  "packages/experimental/client-ui-connectors/cordis.patch.yml",
  "packages/experimental/client-ui-environment/cordis.patch.yml",
  "packages/experimental/client-ui-exec-host/cordis.patch.yml",
  "packages/experimental/client-ui-rewind/cordis.patch.yml",
  "packages/experimental/client-ui-sidechat/cordis.patch.yml",
  "packages/experimental/cot-translation-bundle/cordis.patch.yml",
  "packages/experimental/cua-bundle/cordis.patch.yml",
  "packages/experimental/cua-mcp/cordis.patch.yml",
  "packages/experimental/deepseek-chat-import/cordis.patch.yml",
  "packages/experimental/forge-bundle/cordis.patch.yml",
  "packages/experimental/im-bundle/cordis.patch.yml",
  "packages/experimental/inspector/cordis.patch.yml",
  "packages/experimental/inspector-profile/cordis.patch.yml",
  "packages/experimental/liveshare/cordis.patch.yml",
  "packages/experimental/office-frame-forwarding-bundle/cordis.patch.yml",
  "packages/experimental/personalized-recommendations/cordis.patch.yml",
  "packages/experimental/plugin-market-bundle/cordis.patch.yml",
  "packages/experimental/ralph-bundle/cordis.patch.yml",
  "packages/experimental/read-aloud-bundle/cordis.patch.yml",
  "packages/experimental/schedule-bundle/cordis.patch.yml",
  "packages/experimental/session-auto-resume/cordis.patch.yml",
  "packages/experimental/session-search/cordis.patch.yml",
  "packages/experimental/session-titles-bundle/cordis.patch.yml",
  "packages/experimental/terminal-bundle/cordis.patch.yml",
  "packages/experimental/timeline/cordis.patch.yml",
  "packages/experimental/tool-worktree/cordis.patch.yml",
  "packages/experimental/voice-input-bundle/cordis.patch.yml",
  "packages/subagent/subagent-claude-code/cordis.patch.yml",
  "packages/subagent/subagent-codex/cordis.patch.yml",
];

const firstPartyPatch = (p) => DSH_FIRST_PARTY_PATCHES.find((f) => p === f || p.endsWith(`/${f}`));

// The prefixes under which a tree carries a copy of dsh, and the first file
// that gave each away.
function vendoredDshRoots(paths) {
  const roots = new Map();
  for (const p of paths) {
    const fp = firstPartyPatch(p);
    if (fp && !roots.has(p.slice(0, p.length - fp.length))) roots.set(p.slice(0, p.length - fp.length), p);
  }
  return roots;
}
// An override is a declaration (`--dsw-x:` in a sheet, `"--dsw-x":` in a
// style object). A mention is `var(--dsw-x)`, which every app that embeds the
// dsh web UI writes -- desktop shells, launchers, a mobile client, the themes
// gallery itself. awesome-dsh-themes learned this on 2026-09-02; this prover
// kept matching the mention. Measured 2026-09-29 over the 74 listed rows whose
// receipt was `#--dsw-tokens`: 12 declare an override, 48 only consume the
// tokens, and 14 cite a file that is gone.
const DSW_OVERRIDE = /--dsw-[a-z0-9-]+"?\s*:/i;
// dsh's own rule, ported from the rc.8 source rather than approximated:
// packages/skill/skill-filesystem/src/index.ts `parseFrontmatter` (the first
// line must be exactly `---`, closed by a later line that is exactly `---`,
// both `\r`-tolerant) plus the three refusals in `loadSkillFile` — missing
// frontmatter, `name` or `description` absent, and a `name` that is not
// kebab-case (`SKILL_NAME` in packages/skill/skill/src/index.ts).
//
// The regex this replaces was `/^---\s*\n[\s\S]*?\nname:/m`, which needed a
// newline *before* `name:` — so `---\nname: foo` on the first line, the most
// natural way anyone writes it, did not match, and neither did any CRLF file.
// dsh loads both. 163 candidates were parked under "SKILL.md without
// frontmatter" waiting for a human to look at skills the harness would have
// loaded fine.
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function skillFrontmatter(raw) {
  if (!raw) return null;
  const firstEnd = raw.indexOf("\n");
  if (firstEnd < 0) return null;
  if (raw.slice(0, firstEnd).replace(/\r$/, "") !== "---") return null;
  let lineStart = firstEnd + 1;
  let closing = -1;
  while (lineStart <= raw.length) {
    const nl = raw.indexOf("\n", lineStart);
    const lineEnd = nl < 0 ? raw.length : nl;
    if (raw.slice(lineStart, lineEnd).replace(/\r$/, "") === "---") {
      closing = lineStart;
      break;
    }
    if (nl < 0) return null;
    lineStart = nl + 1;
  }
  if (closing < 0) return null;
  // Top-level `key: value` only. A real YAML parse is not worth a dependency
  // here: dsh needs `name` and `description` to be plain strings, and a nested
  // or folded value for either would fail its `stringField` check too.
  const fields = {};
  for (const line of raw.slice(firstEnd + 1, closing).split("\n")) {
    const m = line.replace(/\r$/, "").match(/^([A-Za-z][\w-]*)\s*:\s*(.*)$/);
    if (!m) continue;
    fields[m[1]] = m[2].trim().replace(/^['"]|['"]$/g, "");
  }
  const { name, description } = fields;
  if (!name || !description) return null;
  if (!SKILL_NAME.test(name)) return null;
  return { name, description };
}

const SKILL_FRONTMATTER = { test: (raw) => skillFrontmatter(raw) !== null };

const parse = (text) => {
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
};

// Returns [section, name] pairs, not bare names: `evidence` is a receipt a
// reader is meant to follow to the exact key, and a plugin's dsh dependency
// lands in peerDependencies or devDependencies about as often as in
// dependencies. Writing `#dependencies.X` for all three produced a path that
// does not resolve in the file it names -- a receipt for the wrong drawer.
const DEP_SECTIONS = ["dependencies", "peerDependencies", "devDependencies"];
const depsOf = (pkg) => DEP_SECTIONS.flatMap(
  (section) => Object.keys(pkg?.[section] ?? {}).map((name) => [section, name]));

// A package.json that is not this repo's own work proves nothing about this
// repo. Distributions and desktop shells vendor the harness tree wholesale, and
// a vendored `@deepseek-ai/dsh-client-connection/package.json` carries a real
// `dsh.client` key — the harness's own. Reading it as the vendoring repo's
// install path admits a fork of dsh as a plugin of dsh.
//
// Caught on cocode-agency/cocode, whose "proof" was a verbatim copy of the
// harness file, `repository.url` still naming deepseek-ai/deepseek-harness. The
// file says whose it is; we just were not reading that line.
//
// Two tells, both from the file itself:
//   - the package NAME is under @deepseek-ai/ — first-party, so a copy
//   - `repository.url` points at a GitHub repo other than the one being proven
//
// Deliberately narrow. A repo publishing under its own scope and depending on
// @deepseek-ai/* is the normal case and stays proven; only a copy of a
// first-party package, or a file that names someone else's repo, is refused.
const ghSlug = (url) => {
  const m = String(url ?? "").match(/github\.com[/:]([^/]+\/[^/#?]+?)(?:\.git)?(?:[/#?]|$)/i);
  return m ? m[1].toLowerCase() : null;
};

// A repo that moved still declares its old slug, so read strictly a renamed
// repo is a copy of itself: Lrxc/dsh-mcp-skills's package.json names
// Lrxc/dsh-manage-hub, its own name before the move. data/renamed.json records the moves
// this registry has applied; a slug it maps onto the repo being proven is that
// repo. A move made before the row was listed is not recorded there and still
// reads as a copy (LanJinGod/dsh-purge, 2026-10-19) -- telling those apart
// costs an API call per row.
const renamedTo = new Map();
{
  const file = read("data/renamed.json");
  for (const r of file.renames ?? []) renamedTo.set(r.from.toLowerCase(), r.to.toLowerCase());
  for (const m of file.duplicates?.merges ?? []) {
    if (m.renamedFrom && m.repo) renamedTo.set(m.renamedFrom.toLowerCase(), m.repo.toLowerCase());
  }
}
const currentSlug = (slug) => {
  const seen = new Set();
  while (renamedTo.has(slug) && !seen.has(slug)) { seen.add(slug); slug = renamedTo.get(slug); }
  return slug;
};

function vendoredFrom(pkg, repo) {
  if (typeof pkg?.name === "string" && pkg.name.startsWith("@deepseek-ai/")) {
    return `vendored first-party package ${pkg.name}`;
  }
  const declared = ghSlug(pkg?.repository?.url ?? pkg?.repository);
  if (declared && repo && currentSlug(declared) !== repo.toLowerCase()) {
    return `package.json declares repository ${declared}`;
  }
  return null;
}

// A package.json is a proof if it names dsh in a way dsh itself reads — and if
// it is this repo's own file rather than a copy of somebody else's.
// `@deepseek-ai/` is not one thing. `dsh-tools` is the harness; `cordis` is the
// DI container the harness happens to be built on and `schemastery` is a schema
// library, both published standalone and usable by anything. Depending on those
// proves you use a DeepSeek library, not that dsh loads you.
const HARNESS_DEP = /^@deepseek-ai\/dsh(-|$)/;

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

function peerRefusal(pkg, runtime = DSH_VERSION) {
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
const WSL_SINCE = "0.2.2-rc.2";
const NODE_PLATFORMS = ["aix", "android", "darwin", "freebsd", "haiku", "linux", "openbsd", "sunos", "win32", "cygwin", "netbsd"];

function platformRefusal(pkg, runtime = DSH_VERSION) {
  const platforms = pkg?.dsh?.bundle?.platforms;
  if (platforms === undefined || semver.lt(runtime, PLATFORMS_SINCE)) return null;
  const wsl = semver.gte(runtime, WSL_SINCE);
  const valid = Array.isArray(platforms) && platforms.length > 0
    && platforms.every((p) => typeof p === "string" && (NODE_PLATFORMS.includes(p) || (wsl && p === "wsl")));
  return valid ? null : { "dsh.bundle.platforms": platforms };
}

// A proof carries `refused` when dsh at DSH_VERSION would refuse the very
// package it cites. The install path is still real, so the proof stands; what
// the caller may not do is stamp DSH_VERSION on it.
function proveFromPackage(pkg, path, repo) {
  if (!pkg) return null;
  if (vendoredFrom(pkg, repo)) return null;
  const refused = peerRefusal(pkg) ?? undefined;
  if (pkg.dsh?.bundle) {
    return { evidence: `${path}#dsh.bundle`, why: "dsh.bundle manifest", refused: refused ?? platformRefusal(pkg) ?? undefined };
  }
  // Only the keys dsh reads. At dsh-v0.2.0-rc.2 that is `bundle`
  // (plugin-manager/src/index.ts:545 refuses a package without it), `client`
  // (test-support/client-runtime/src/assembly/bundle-roster.ts:75) and
  // `profile` (app-boot/src/profile-plugins.ts:66). Until 2026-10-07 any `dsh`
  // object passed, so `{ "comment": "...", "plugin": true }` was a receipt and
  // 42 listed rows stood on keys dsh never looks at.
  if (pkg.dsh?.client || pkg.dsh?.profile) {
    return { evidence: `${path}#dsh.${Object.keys(pkg.dsh).join("+")}`, why: "dsh manifest", refused };
  }
  // Take the harness dep, not merely the first `@deepseek-ai/` one. `ds[0]` was
  // an alphabetical accident: `cordis` and `schemastery` both sort ahead of
  // every `dsh-*`, so a package.json naming both got the receipt that proves
  // the least. 421 listed rows cited a generic library; 27 of 30 hand-checked
  // had a real harness dep in the very same file.
  const ds = depsOf(pkg).filter(([, d]) => HARNESS_DEP.test(d));
  if (ds.length) {
    const [section, name] = ds[0];
    return { evidence: `${path}#${section}.${name}`, why: `depends on ${name}`, refused, weak: true, app: embedsHarness(pkg) };
  }
  return null;
}

// A dependency on the harness is the weakest proof a package.json carries: dsh
// loads a package for its manifest, not for what it imports. So it is `weak`,
// and it no longer ends the search. Hand-checking 2026-09-29's admissions off
// raw.githubusercontent found monorepos proven by their private root's
// devDependency while the real plugins sat in packages/plugin-*/package.json
// with their own patch files -- a receipt for the wrong package.
//
// The sharpest case is `@deepseek-ai/dsh` itself, the app. A plugin imports
// harness libraries; an application built on dsh (a desktop shell, a server
// distribution, a web workspace) depends on the whole harness. Of 678 listed
// rows proven by a dependency, 157 are a private package depending on the app
// package; of 17 such proofs in that day's queue, 10.
const embedsHarness = (pkg) => pkg?.private === true && depsOf(pkg).some(([, d]) => d === "@deepseek-ai/dsh");

// The rejection names the file and the field, because the author is the one
// person who can fix it, and the fix is one range.
const refusalReason = (evidence, refused) => Object.hasOwn(refused, "dsh.bundle.platforms")
  ? `dsh ${DSH_VERSION} refuses to activate it on any host: ${evidence.replace(/#.*/, "")} `
    + `${JSON.stringify(refused)} is not a nonempty list of Node platform names${semver.gte(DSH_VERSION, WSL_SINCE) ? " or wsl" : ""} `
    + "(packages/boot/app-boot/src/bundle-platform.ts)"
  : `dsh ${DSH_VERSION} refuses to install it: ${evidence.replace(/#.*/, "")} `
  + `${Object.keys(refused).some((k) => k.startsWith("engines")) ? "" : "peerDependencies "}`
  + `${JSON.stringify(refused)} exclude ${DSH_VERSION} `
  + "(packages/boot/app-boot/src/plugin-compatibility.ts)";

// Plenty of real plugins ship with the GitHub description field blank and
// their package.json description missing, and say what they are in the first
// line of the README instead. Reading that line is still copying the author,
// which is the rule; skipping it threw away one proven plugin in eight.
function ledeFromReadme(text) {
  if (!text) return null;
  const body = text
    .slice(0, 8000)
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/<[^>]+>/g, " ");
  const strip = (line) => line
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ") // images
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1") // links keep their text
    // A one-line blockquote is the commonest way a README states its tagline,
    // and the loop above keeps it when it reads as a sentence. The marker is
    // markup like the rest of these; leaving it in published six rows whose
    // description opened with a literal `> `.
    .replace(/^>\s*/, "")
    .replace(/[*_`]+/g, "")
    .replace(/\s+/g, " ")
    .trim();

  // `# dsh-trim · 去除空白` is the repo name and then the subject, which is the
  // commonest Chinese README opening in this ecosystem. Skipping every heading
  // threw the subject away and let the loop walk on to the install section.
  // Only the part after the separator is taken, and only when it is not just
  // the repo name again.
  const subtitle = (line) => {
    const m = line.replace(/^#{1,6}\s+/, "").split(/\s+[·|—–-]\s+|\s+[:：]\s*/);
    if (m.length < 2) return null;
    const tail = strip(m.slice(1).join(" · "));
    return tail && displayWidth(tail) >= 8 ? tail : null;
  };

  let headingSubject = null;
  for (let line of body.split(/\r?\n/)) {
    line = line.trim();
    if (!line) continue;
    if (/^#{1,6}\s/.test(line)) {
      headingSubject ??= subtitle(line);
      continue;
    }
    if (/^[-*_]{3,}$/.test(line)) continue;
    if (/^[[!|>]/.test(line) && !/[.。！!？?]/.test(line)) continue; // badge wall, TOC, language switcher
    line = strip(line);
    // 20 `String.length` is a bar for Latin prose. `纯 Node 实现，无网络依赖。`
    // is 17 and a full sentence; the install line below it is exactly 20 and
    // says nothing -- which is how 164 rows ended up describing installation
    // rather than the plugin. Width counts a CJK glyph as the morpheme it is.
    if (displayWidth(line) >= 20) return line;
  }
  return headingSubject;
}

// Root read: three free file fetches, which settles most repos.
async function proveRoot(repo) {
  const [pkgText, skill, readme] = await Promise.all([
    raw(repo, "package.json"),
    raw(repo, "SKILL.md"),
    raw(repo, "README.md"),
  ]);
  const pkg = parse(pkgText);
  const facts = {
    hasPkg: !!pkg,
    pkgName: pkg?.name ?? null,
    pkgDesc: pkg?.description ?? null,
    private: pkg?.private === true,
    cordis: depsOf(pkg).some(([, d]) => d === "cordis" || d.startsWith("cordis-")
      || d === "@deepseek-ai/cordis" || d.startsWith("@deepseek-ai/cordis-")
      || d === "@deepseek-ai/schemastery"),
    hasSkill: !!skill,
    skillFrontmatter: skill ? SKILL_FRONTMATTER.test(skill) : false,
    hasReadme: !!readme,
    readmeLede: ledeFromReadme(readme),
    empty: !pkg && !readme && !skill,
  };

  const fromPkg = proveFromPackage(pkg, "package.json", repo);
  if (fromPkg) return { proof: fromPkg, facts };
  if (facts.hasSkill && facts.skillFrontmatter) {
    return { proof: { evidence: "SKILL.md#frontmatter", why: "SKILL.md with frontmatter" }, facts };
  }
  return { proof: null, facts };
}

// Deep read: one API call for the tree, then free reads of whatever it points
// at. Most theme and monorepo repos ship their plugin under packages/<name>/,
// and a root-only gate throws every one of them away — that mistake cost the
// registry 271 real entries once already.
async function proveDeep(repo) {
  const tree = await gh(`/repos/${repo}/git/trees/HEAD?recursive=1`);
  // Gone and unreadable are different facts and deserve different words: one
  // is a repo that 404s, the other is a fetch that lost. Neither is a verdict
  // on one observation — krimvp/dsh-airlock 404'd for fifteen hours and came
  // back — so both are reported, and nothing is deleted here.
  if (tree?.__missing) return { proof: null, facts: { tree: "gone" } };
  if (!tree || !Array.isArray(tree.tree)) return { proof: null, facts: { tree: "unreadable" } };
  const blobs = tree.tree
    .filter((n) => n.type === "blob")
    .map((n) => n.path)
    .filter((p) => !SKIP_PATH.test(p));
  const roots = vendoredDshRoots(blobs);
  const vendored = roots.size ? [...roots.values()][0] : undefined;
  const paths = blobs.filter((p) => ![...roots.keys()].some((r) => DSH_TOP_DIRS.some((d) => p.startsWith(`${r}${d}/`))));

  const nestedPkgs = paths.filter((p) => p.endsWith("package.json") && p !== "package.json").slice(0, 20);
  let weakNested = null;
  for (const p of nestedPkgs) {
    const pkg = parse(await raw(repo, p));
    const proof = proveFromPackage(pkg, p, repo);
    if (!proof) continue;
    const found = {
      proof: { ...proof, path: dirname(p), pkgName: pkg.name ?? null, pkgDesc: pkg.description ?? null },
      facts: { tree: paths.length },
    };
    if (!proof.weak) return found;
    weakNested ??= found;
  }

  const skills = paths.filter((p) => /(^|\/)SKILL\.md$/i.test(p) && p.split("/").length <= 3);
  for (const p of skills) {
    const text = await raw(repo, p);
    if (text && SKILL_FRONTMATTER.test(text)) {
      return {
        proof: { evidence: `${p}#frontmatter`, why: "nested SKILL.md", path: dirname(p) === "." ? undefined : dirname(p) },
        facts: { tree: paths.length },
      };
    }
  }

  // The flat lane. dsh mounts a skill root and walks its entries: a directory
  // becomes `<dir>/SKILL.md`, and *any top-level file ending in `.md`* is a
  // skill in its own right --
  //
  //   packages/skill/skill-filesystem/src/index.ts (0.1.1-rc.2)
  //     :725  ? { path: join(entry.path, 'SKILL.md'), directory: entry.path }
  //     :726  : entry.type === 'file' && entry.name.endsWith('.md')
  //
  // CONTRIBUTING has documented both shapes since the frontmatter fix ("flat
  // `<name>.md`"), but this prover only ever matched files literally named
  // SKILL.md, so a repo that ships its skill as `how-to-thing.md` proved
  // nothing and was rejected for having "no SKILL.md" -- about a file dsh
  // would have loaded. Same failure as the frontmatter regex: the registry
  // was refusing work it had already found.
  //
  // No name filter beyond `.md`, deliberately: the frontmatter gate is the
  // filter, and it is dsh's, not ours. A README without `---` on line 1, a
  // kebab-case `name` and a `description` is not a skill to dsh and is not one
  // here either.
  const flat = paths.filter((p) => !p.includes("/") && /\.md$/i.test(p) && !/^SKILL\.md$/i.test(p));
  for (const p of flat) {
    const text = await raw(repo, p);
    if (text && SKILL_FRONTMATTER.test(text)) {
      return {
        proof: { evidence: `${p}#frontmatter`, why: "flat top-level <name>.md skill" },
        facts: { tree: paths.length },
      };
    }
  }

  // Shallowest first. Tree order sorts `.backup-x/cordis.patch.yml` ahead of
  // the root `cordis.patch.yml` the package actually points at (found by hand
  // on LanJinGod/dsh-purge, 2026-10-19).
  //
  // Inside a copy of dsh, a patch is the copier's only if the package beside
  // it is. fufankeji/FF-FDE-Delivery-Workbench (2026-10-26) is a project
  // snapshot carrying a copy of dsh, and inside that copy a `third-party/`
  // copy of Degurechaff57/dsh-openapi. The package.json lane refused that
  // manifest (its repository names Degurechaff57), and the patch beside it
  // proved the snapshot anyway. Only under a copy of dsh: outside one, 492 of
  // the 620 listed patch receipts sit beside a package.json that names
  // another repo or an @deepseek-ai/ name (measured the same day), mostly
  // authors borrowing the first-party scope or a template's repository field,
  // and refusing those is a policy change, not this fix.
  const depth = (p) => p.split("/").length;
  const pathSet = new Set(paths);
  const underCopy = (p) => [...roots.keys()].some((r) => p.startsWith(r));
  let patch;
  for (const p of paths.filter((x) => /cordis\.patch\.ya?ml$/i.test(x)).sort((a, b) => depth(a) - depth(b))) {
    const beside = dirname(p) === "." ? "package.json" : `${dirname(p)}/package.json`;
    if (underCopy(p) && pathSet.has(beside) && vendoredFrom(parse(await raw(repo, beside)), repo)) continue;
    patch = p;
    break;
  }
  if (patch) {
    return {
      proof: { evidence: patch, why: "cordis patch layer", path: dirname(patch) === "." ? undefined : dirname(patch) },
      facts: { tree: paths.length },
    };
  }

  // A stylesheet that overrides dsh's own `--dsw-*` design tokens is a real
  // install path for a skin, and the only one a pure-CSS theme has.
  for (const p of paths.filter((x) => /\.(css|scss)$/i.test(x)).slice(0, 6)) {
    const text = await raw(repo, p);
    if (text && DSW_OVERRIDE.test(text)) {
      return { proof: { evidence: `${p}#--dsw-tokens`, why: "dsw token override" }, facts: { tree: paths.length } };
    }
  }

  // Depending on dsh is what a distribution's own packaging does, so in a
  // tree that carries dsh it proves nothing.
  if (vendored) return { proof: null, facts: { tree: paths.length, vendored } };
  return weakNested ?? { proof: null, facts: { tree: paths.length } };
}

const NO_PATH = "no dsh install path at any depth: no dsh manifest, no @deepseek-ai dependency, no top-level .md carrying skill frontmatter";

// A distribution of dsh is not a plugin of dsh, but whether one belongs here
// is the same maintainer's call as an application built on it.
const distribution = (repo, facts, vendored) => ({
  repo, verdict: "review", facts,
  reason: `a distribution of dsh: the tree carries dsh's own ${vendored}, and nothing outside that copy declares a dsh manifest, a skill, or a patch`,
});

async function triage(repo, { deep = true } = {}) {
  const root = await proveRoot(repo);
  if (root.proof && !(root.proof.weak && deep)) return { repo, verdict: "accept", ...root.proof, facts: root.facts };

  if (root.proof) {
    const deepRead = await proveDeep(repo);
    if (deepRead.proof && !deepRead.proof.weak) {
      return { repo, verdict: "accept", ...deepRead.proof, facts: { ...root.facts, ...deepRead.facts } };
    }
    // Whether an application built on dsh belongs in a registry of things dsh
    // loads is a maintainer's call, not a regex's, so it waits for one.
    if (deepRead.facts.vendored) return distribution(repo, root.facts, deepRead.facts.vendored);
    if (root.proof.app) {
      return {
        repo, verdict: "review", facts: root.facts,
        reason: "an application built on dsh: a private package.json that depends on @deepseek-ai/dsh itself, and nothing in the tree declares a dsh manifest, a skill, or a patch",
      };
    }
    return { repo, verdict: "accept", ...root.proof, facts: root.facts };
  }

  if (deep) {
    const deepRead = await proveDeep(repo);
    if (deepRead.proof) {
      return { repo, verdict: "accept", ...deepRead.proof, facts: { ...root.facts, ...deepRead.facts } };
    }
    if (deepRead.facts.tree === "gone") {
      return { repo, verdict: "reject", reason: "repo gone (404) at triage time", gone: true, recheck: true, facts: root.facts };
    }
    if (deepRead.facts.tree === "unreadable") {
      return { repo, verdict: "reject", reason: "repo tree unreadable at triage time", recheck: true, facts: root.facts };
    }
    // A distribution of dsh is not a plugin of dsh, but whether one belongs
    // here is the same maintainer's call as an application built on it.
    if (deepRead.facts.vendored) return distribution(repo, root.facts, deepRead.facts.vendored);
    root.facts.tree = deepRead.facts.tree;
  }

  // Two shapes are close enough to real that a machine should not decide them.
  if (root.facts.cordis) {
    return { repo, verdict: "review", reason: "cordis plugin with no dsh manifest", facts: root.facts };
  }
  // Not a close call once you read the loader. dsh logs
  // `skill file <path> ignored: missing YAML frontmatter` and returns
  // undefined, so a SKILL.md without usable frontmatter is not a skill dsh
  // discovers — it is a markdown file. Held for a human, this was the largest
  // and fastest-growing bucket in the queue and nobody could have decided it
  // any differently. It rechecks like any other snapshot rejection, so adding
  // frontmatter is all it takes to come back.
  if (root.facts.hasSkill) {
    return {
      repo,
      verdict: "reject",
      reason: "SKILL.md present but dsh would ignore it: frontmatter must open on line 1 with `---` and set a kebab-case `name` plus a `description` (packages/skill/skill-filesystem/src/index.ts)",
      recheck: true,
      facts: root.facts,
    };
  }
  if (root.facts.empty) {
    return { repo, verdict: "reject", reason: "empty repo: no package.json, no README, no SKILL.md", recheck: true, facts: root.facts };
  }
  return { repo, verdict: "reject", reason: NO_PATH, recheck: true, facts: root.facts };
}

// --- entry construction -----------------------------------------------------

// Descriptions are copied from upstream and only cleaned, never written. The
// registry does not get to improve on what an author said about their own
// project; it only refuses to pass on star-begging and emoji walls.
const STAR_BEG = /[【\[(]\s*(求[⭐★*]+|求star|please\s*star|star\s*me|点个?[⭐★]|欢迎star)\s*[】\])]/gi;
const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2B00}-\u{2BFF}]/gu;
const MOJIBAKE = /\?{4,}|�/;

// "After installing, call the tool this plugin registers" describes the act of
// installing, not the plugin. 164 rows carried this one sentence verbatim --
// it clears every length gate and tells a reader nothing, which is the exact
// failure the gates exist to catch. Refusing it here lets the next lane (the
// repo's own blurb, then the README lede) supply a real one.
const INSTALL_BOILERPLATE = /^安装后.{0,12}(调用|使用).{0,16}(工具|插件|命令).{0,6}$/;

// A minimum length written in `String.length` is a minimum written for Latin.
// `波黑国家` is four characters and a complete description ("Bosnia and
// Herzegovina country info"); `dsh plugin` is ten and says nothing. A CJK
// glyph is a morpheme, so it is weighted as one -- the same bilingual
// assumption TAG_RULES below is already built on.
//
// The weight is 3, not 2, because 2 was still Latin-shaped: it set the floor
// at four glyphs and kept refusing `协方差` (covariance) and `锕元素`
// (actinium). Measured against the queue: weight 2 recovered 92 of the 146
// proven repos parked as "no usable description" and left 54; weight 3
// recovers 51 of those 54, every one of them a precise three-glyph noun
// phrase. Two glyphs stays refused -- that is where a fragment starts.
const CJK = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]|[\u{20000}-\u{2FFFF}]/u;
const CJK_WEIGHT = 3;
const displayWidth = (s) => [...s].reduce((n, ch) => n + (CJK.test(ch) ? CJK_WEIGHT : 1), 0);

const tidyDescription = (input) => String(input)
  .replace(/\r?\n/g, " ")
  .replace(STAR_BEG, " ")
  .replace(EMOJI, " ")
  .replace(/\s+/g, " ")
  .replace(/^[\s>|·•\-—:：,，.。]+/, "")
  .trim();

function cleanDescription(input) {
  if (!input) return null;
  let s = tidyDescription(input);
  if (MOJIBAKE.test(s)) return null; // arrives destroyed; passing it on helps nobody
  if (INSTALL_BOILERPLATE.test(s)) return null;
  if (displayWidth(s) < 8) return null;
  if (s.length > 200) {
    // A whole sentence first, then a clause, then a word, and an ellipsis
    // whenever the cut does not end a sentence. The bare space used to sit in
    // the same max() as the clause separators and was nearly always the latest
    // match, so 1,875 rows stopped mid-clause with nothing saying they were
    // cut: "...provider channels (gpt-image-2 /" (#168). The themes prover had
    // the same bug and fixed it on 2026-09-29. One character is kept back for
    // the ellipsis so the schema's 200 still holds.
    const cut = s.slice(0, 199);
    const sentence = Math.max(...[". ", "! ", "? ", "。", "！", "？"].map((m) => cut.lastIndexOf(m)));
    if (sentence > 100) {
      s = cut.slice(0, sentence + 1);
    } else {
      const clause = Math.max(
        cut.lastIndexOf("; "), cut.lastIndexOf("，"), cut.lastIndexOf(", "),
        cut.lastIndexOf("、"), cut.lastIndexOf(" · "), cut.lastIndexOf(" — "));
      const at = clause > 120 ? clause : cut.lastIndexOf(" ");
      s = `${(at > 120 ? cut.slice(0, at) : cut).replace(/[\s,;:·、，：—(（/-]+$/, "")}…`;
    }
  }
  return displayWidth(s) >= 8 ? s : null;
}

// Functional areas, matching data/schema.json's tag enum. Bilingual because
// most of this ecosystem writes its descriptions in Chinese.
const TAG_RULES = [
  ["fun", /\b(pet|pets|desktop.?pet|game|tamagotchi|toy|fortune|music|ambien|mascot|wallpaper|emoji|cat|dog|whale|christmas|firework)\b|宠物|桌宠|游戏|摸鱼|娱乐|音乐|壁纸/i],
  ["vision", /\b(vision|image|ocr|screenshot|multimodal|vlm|diagram|图像|截图|视觉|识图|绘图|画图)\b/i],
  ["channels", /\b(telegram|feishu|lark|wecom|wechat|dingtalk|slack|discord|whatsapp|qq|matrix|email|sms|bark)\b|飞书|钉钉|企业微信|微信|邮件/i],
  ["notifications", /\b(notif|notify|alert|toast|remind|ding|bell|push)\b|通知|提醒|提示音/i],
  ["usage", /\b(cost|token.?(usage|count|stat)|billing|quota|spend|price|balance|budget|usage)\b|费用|成本|额度|余额|计费|用量/i],
  ["memory", /\b(memory|memories|recall|context.?(engine|manage|compact)|session|history|rewind|checkpoint|compact|persist)\b|记忆|上下文|会话|历史|回滚/i],
  ["agents", /\b(agent|subagent|sub-agent|orchestrat|workflow|multi.?agent|swarm|team|roundtable|plan.?mode|task.?(graph|queue|runner)|schedul|cron|autonom|pipeline)\b|智能体|多agent|编排|工作流|任务|计划|定时/i],
  ["models", /\b(provider|router|routing|fallback|model.?(switch|select|route|config)|openrouter|anthropic|openai|gemini|claude|kimi|glm|qwen|ollama|litellm|proxy|relay|api.?key)\b|模型|路由|中转|供应商/i],
  ["interop", /\b(claude.?code|codex|opencode|gemini.?cli|cursor|migrat|import|export|bridge|compat|convert|hermes|copilot|zed)\b|迁移|互通|兼容/i],
  ["marketplace", /\b(marketplace|market|store|registry|installer|manager|hub|catalog|awesome|discover)\b|市场|商店|安装器|插件管理/i],
  ["safety", /\b(permission|approval|guard|gate|sandbox|redact|secret|audit.?(log)?|security|allowlist|blocklist|confirm|safe)\b|权限|审批|安全|脱敏|防护/i],
  ["observability", /\b(observab|telemetry|trace|tracing|log|logging|monitor|diagnos|evidence|provenance|inspect|debug|metrics|dashboard|stat)\b|监控|日志|追踪|诊断|可观测/i],
  ["devtools", /\b(scaffold|template|boilerplate|dev.?(kit|tool|skill)|sdk|test|lint|publish|build|release|plugin.?dev|hot.?reload|typescript|cli.?tool)\b|脚手架|开发|模板|调试工具|发布/i],
  ["knowledge", /\b(rag|research|knowledge|wiki|docs?|documentation|paper|search.?(engine)?|learn|note|obsidian|zotero|arxiv)\b|知识|文档|论文|笔记|检索/i],
  ["terminal", /\b(tui|terminal|cli.?(ui|shell)|desktop|tray|menubar|electron|tauri|native.?app|status.?line|statusline)\b|终端|桌面|托盘/i],
  ["ui", /\b(web.?ui|webui|gui|panel|sidebar|theme|skin|layout|css|frontend|interface|render|markdown.?(view|render)|chat.?ui|ux)\b|界面|侧边栏|面板|主题|皮肤|前端/i],
  ["capabilities", /\b(tool|browser|fetch|crawl|scrape|file|filesystem|database|sql|shell|bash|exec|mcp|api|voice|tts|stt|speech|pdf|excel|office|weather|map|calendar)\b|工具|浏览器|抓取|文件|数据库|语音|朗读/i],
];

// Score by how many distinct keywords each area hits; rule order only breaks
// ties. Order alone made the first-listed area win even when a later one was
// the obvious subject, e.g. an approval gate tagged `models` for naming one.
// `capabilities` is the catch-all, so it needs a real hit to beat a specific.
function tagsFor(text) {
  const scored = [];
  TAG_RULES.forEach(([tag, re], order) => {
    const m = text.match(new RegExp(re.source, `${re.flags.replace("g", "")}g`));
    if (!m) return;
    const distinct = new Set(m.map((x) => x.toLowerCase())).size;
    scored.push({ tag, score: tag === "capabilities" ? distinct - 0.5 : distinct, order });
  });
  scored.sort((a, b) => b.score - a.score || a.order - b.order);
  return scored.slice(0, 2).map((s) => s.tag).length ? scored.slice(0, 2).map((s) => s.tag) : ["capabilities"];
}

// Themes belong to the sibling registry, so this one routes them out rather
// than absorbing them. The repo name has to say what the thing is: a launcher
// and a balance HUD both embed the web UI and both ship `--dsw-*` CSS.
const THEME_WORDS = /\b(theme|skin|colou?r.?scheme|palette|dark.?mode|light.?mode|wallpaper|background)\b|主题|皮肤|配色|壁纸|背景|换肤/i;
// "Background" is also where jobs run. Two of the 138 repos routed on
// 2026-12-22 compact context or show jobs there, and neither registry had them.
const BACKGROUND_WORK = /\bbackground\s+(jobs?|tasks?|agents?|process(es)?|commands?|sessions?|(context\s+)?compaction)\b/gi;
const isTheme = (repo, description) =>
  THEME_WORDS.test((description ?? "").replace(BACKGROUND_WORK, "")) && /theme|skin|配色|主题|皮肤|wallpaper|壁纸|background|-bg\b|_bg\b/i.test(repo.split("/")[1]);

function nameFor(repo, taken) {
  const [owner, base] = repo.split("/");
  const stem = base.replace(/\.git$/, "").slice(0, 64);
  if (!taken.has(stem.toLowerCase())) { taken.add(stem.toLowerCase()); return stem; }
  // Collision policy: rename upstream if you can, suffix only if you cannot.
  // The suffix is the owner, so two projects with the same idea stay telling
  // apart at a glance.
  const suffix = owner.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8) || "x";
  let candidate = `${stem.slice(0, 63 - suffix.length)}-${suffix}`;
  let n = 2;
  while (taken.has(candidate.toLowerCase())) candidate = `${stem.slice(0, 60 - suffix.length)}-${suffix}-${n++}`;
  taken.add(candidate.toLowerCase());
  return candidate;
}

// Key order matches the existing file so a diff shows what changed, not that
// the serializer moved. Anything not on the list keeps its value and lands at
// the end: a reorderer that drops what it does not recognise is a data-loss
// bug waiting for the next schema field, and this one ate every `featured`
// pick on its first run.
const KEY_ORDER = ["name", "repo", "path", "description", "category", "official", "featured", "added",
  "lastVerified", "verifiedAgainst", "status", "evidence", "npm", "install", "stars", "starsUpdated", "tags", "pushedAt"];
const ordered = (o) => {
  const rest = Object.keys(o).filter((k) => !KEY_ORDER.includes(k));
  return Object.fromEntries(
    [...KEY_ORDER, ...rest].filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
};

// --- runner -----------------------------------------------------------------

async function pooled(items, worker, label) {
  const results = [];
  const queue = [...items];
  let done = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (queue.length) {
      const item = queue.shift();
      results.push(await worker(item));
      if (++done % 100 === 0) console.error(`triage: ${label} ${done}/${items.length} (api ${apiCalls})`);
    }
  }));
  return results;
}

const registry = read("data/plugins.json");
const rejectedFile = read("data/rejected.json");
const candidatesFile = read("data/candidates.json");

// --- mode: --prove ----------------------------------------------------------
// Re-read every listed entry and record where its install path actually is.
// 2,751 of 2,760 rows say `status: verified` and nothing in the repo has ever
// checked one. This turns that claim into a citation, or removes it.

if (PROVE) {
  const targets = registry.plugins
    .filter((p) => !p.official)
    .filter((p) => !EVIDENCE_FILTER || (p.evidence ?? "").includes(EVIDENCE_FILTER))
    .filter((p) => !REPO_FILTER || REPO_FILTER.includes(p.repo.toLowerCase()))
    .slice(0, LIMIT);
  console.error(`triage: proving ${targets.length} listed entries (skipping ${registry.plugins.length - targets.length} first-party/limited)`);
  const results = await pooled(targets, async (p) => {
    // An entry with a `path` names its own subdirectory: prove that, not the
    // repo root, or a monorepo's root package.json answers for all of them.
    if (p.path) {
      const pkg = parse(await raw(p.repo, `${p.path}/package.json`));
      const proof = proveFromPackage(pkg, `${p.path}/package.json`, p.repo);
      if (proof) return { entry: p, verdict: "accept", ...proof };
      const skill = await raw(p.repo, `${p.path}/SKILL.md`);
      if (skill && SKILL_FRONTMATTER.test(skill)) {
        return { entry: p, verdict: "accept", evidence: `${p.path}/SKILL.md#frontmatter`, why: "SKILL.md" };
      }
      // The patch lane writes a `path` too, and this branch never re-read a
      // patch, so every nested patch receipt fell to the root-only triage
      // below and came back unproven.
      const ev = p.evidence ?? "";
      if (/cordis\.patch\.ya?ml$/i.test(ev) && dirname(ev) === p.path && !firstPartyPatch(ev) && await raw(p.repo, ev)) {
        return { entry: p, verdict: "accept", evidence: ev, why: "cordis patch layer" };
      }
    }
    // Past this point the row's own `path` proved nothing (or it has none),
    // so the whole tree is read: a receipt that is dsh's own patch file may
    // have something of the repo's own beside the copy, and a row whose
    // directory is gone may have moved (#180's bundle dir became 267 skill
    // dirs, which a root-only read cannot see).
    const t = await triage(p.repo, { deep: true });
    // The row's own `path` proved nothing, so whatever the repo proves now
    // lives somewhere else. Applying that proof under the old `path` wrote a
    // receipt for one directory onto a row naming another: #180's row kept
    // `path: dsh-plugin` for a directory deleted a month earlier. The row
    // moves with its proof -- unless another row of the same repo already
    // sits there, in which case the proof is that row's and this one is gone.
    if (p.path && t.verdict === "accept") {
      const to = (t.path ?? "").toLowerCase();
      const owner = registry.plugins.find((o) => o !== p && o.repo.toLowerCase() === p.repo.toLowerCase()
        && (o.path ?? "").toLowerCase() === to);
      if (owner) return { entry: p, verdict: "reject", reason: `${p.path}/ no longer proves an install path; the repo's proof belongs to ${owner.name}` };
      return { entry: p, ...t, relocated: true };
    }
    return { entry: p, ...t };
  }, "prove");

  const proven = results.filter((r) => r.verdict === "accept");
  const unproven = results.filter((r) => r.verdict !== "accept");
  const gone = unproven.filter((r) => r.gone);
  const refusedNow = proven.filter((r) => r.refused);
  console.error(`triage: proven ${proven.length}, unproven ${unproven.length} of ${results.length}`);
  if (refusedNow.length) {
    console.error(`triage: ${refusedNow.length} proven row(s) carry dsh peers ${DSH_VERSION} refuses; their verifiedAgainst is left as it was`);
  }
  // Nothing in this pipeline has ever checked whether a listed repo still
  // exists. A row pointing at a 404 is the one kind of wrong a registry
  // cannot argue with, so it gets named rather than buried in a tally.
  if (gone.length) {
    console.error(`triage: ${gone.length} listed repo(s) now 404 — confirm on a second run before removing:`);
    for (const g of gone) console.error(`  - ${g.entry.repo} (${g.entry.name})`);
  }

  // `broken` means a human confirmed the repository is gone, singly, against
  // the REST API — the method data/gone.json documents. It is a stronger claim
  // than anything this pass makes, and this pass used to overwrite it: a
  // --prove run flipped 59 confirmed-dead rows to verified/unverified, which
  // took `gone` on /api/plugins from 59 to 0. A registry that quietly stops
  // disclosing its dead rows is doing the exact thing this one accuses other
  // directories of, and it took one flag to do it.
  //
  // So a prove pass may PROMOTE a broken row it can now read — repos do come
  // back; two of these did — but it may never silently demote the marking to
  // "unverified" on a tree it merely failed to fetch.
  const goneNow = new Set(gone.map((g) => g.entry.name));
  let leftAsIs = 0;

  const byEntry = new Map(results.map((r) => [r.entry.name, r]));
  for (const p of registry.plugins) {
    const r = byEntry.get(p.name);
    if (!r) continue;
    if (p.status === "broken" && r.verdict !== "accept") {
      // Still unreadable, and already confirmed dead by hand. Leave it alone.
      continue;
    }
    if (unread.has(p.repo.toLowerCase()) && (r.verdict !== "accept" || r.relocated)) {
      leftAsIs += 1;
      continue;
    }
    if (r.verdict !== "accept" && goneNow.has(p.name)) {
      // Newly 404 on this pass. One observation is not a confirmation, so the
      // row keeps its claim and the run names it for a human to check.
      continue;
    }
    if (r.verdict === "accept") {
      // The old `path` pointed into a copy of dsh, or at a directory that is
      // gone; the new proof names its own.
      if (firstPartyPatch(p.evidence ?? "") || r.relocated) {
        if (r.path) p.path = r.path;
        else delete p.path;
      }
      // A moved row can change kind: #180's bundle directory became skills.
      if (r.relocated) {
        if (r.evidence.endsWith("#frontmatter")) p.category = "skill";
        else if (p.category === "skill") p.category = "plugin";
      }
      p.evidence = r.evidence;
      p.status = "verified";
      // The file still proves an install path, but dsh at this version would
      // refuse the package; stamping the version would say it installs.
      if (!r.refused) {
        p.lastVerified = TODAY;
        p.verifiedAgainst = DSH_VERSION;
      }
    } else {
      // Never delete a row on a machine's say-so — an unreadable tree and a
      // dead project look identical from here. Drop the claim, keep the row,
      // and let the next pass or a human settle it.
      delete p.evidence;
      p.status = "unverified";
    }
  }
  if (leftAsIs) console.error(`triage: ${leftAsIs} row(s) left as they were: GitHub would not serve a file they rest on; prove them again`);
  const rewritten = registry.plugins.map(ordered);

  if (REPORT) {
    writeFileSync(REPORT, `${JSON.stringify(results.map((r) => ({
      repo: r.entry.repo, name: r.entry.name, verdict: r.verdict, evidence: r.evidence ?? null, reason: r.reason ?? null,
      refused: r.refused ?? null,
    })), null, 2)}\n`);
  }
  if (!DRY) {
    write("data/plugins.json", { ...registry, updated: TODAY, plugins: rewritten });
    console.error(`triage: rewrote data/plugins.json with evidence on ${proven.length} entries`);
  } else {
    console.error("triage: --dry-run, nothing written");
  }
  process.exit(0);
}

// --- mode: --redescribe -----------------------------------------------------
// Repair listed rows whose stored description the gates now refuse. This does
// not rewrite descriptions the registry is happy with, and it still never
// writes one: it re-runs the same three author-owned lanes (package.json, the
// repo blurb, the README lede) against the repo as it stands today.
//
// It exists because the gates were Latin-shaped. A CJK blurb of four glyphs
// was refused as "too short" and the loop fell through to the README, where a
// 20-character bar walked past two real sentences and landed on the install
// section -- so 164 rows described how to install a plugin instead of what it
// does, all of them carrying the identical sentence. Fixing the gate only
// helps rows admitted after the fix; these were admitted before it.
//
// The same holds for the old 200-character clip, which cut at the last space.
// A row it cut is repaired only when its stored text is still a prefix of
// what the author's own lane says today and that lane runs past the cap, so a
// description a contributor wrote by hand is never touched.

if (REDESCRIBE) {
  const refused = (p) => !cleanDescription(p.description);
  const maybeClipped = (p) => p.description.length > 120 && !/[.!?。！？…]$/.test(p.description);
  const broken = registry.plugins.filter((p) => !p.official && (refused(p) || maybeClipped(p)));
  console.error(`triage: ${broken.length} listed row(s) carry a description the gates refuse or the old clip may have cut`);

  const blurb = await blurbs([...new Set(broken.filter((p) => !refused(p)).map((p) => p.repo))]);

  const results = await pooled(broken, async (p) => {
    const clip = !refused(p);
    const [pkgText, readme, meta] = await Promise.all([
      raw(p.repo, p.path ? `${p.path}/package.json` : "package.json"),
      raw(p.repo, p.path ? `${p.path}/README.md` : "README.md"),
      clip ? null : gh(`/repos/${p.repo}`),
    ]);
    const lanes = [parse(pkgText)?.description, clip ? blurb.get(p.repo) : meta?.description, ledeFromReadme(readme)];
    let description;
    if (clip) {
      const source = lanes.find((l) => {
        const full = l ? tidyDescription(l) : "";
        return full.length > 200 && full.startsWith(p.description);
      });
      const recut = source ? cleanDescription(source) : null;
      description = recut !== p.description ? recut : null;
    } else {
      description = lanes.reduce((d, l) => d ?? cleanDescription(l), null);
    }
    // `was` is captured here, not read back at report time: the writeback
    // below mutates the very row `entry` points at, so a report that reads
    // `entry.description` shows the new value in both columns and silently
    // claims every repair was a no-op.
    return { entry: p, was: p.description, description, gone: meta?.__missing === true, clip };
  }, "redescribe");

  const fixed = results.filter((r) => r.description);
  const stuck = results.filter((r) => !r.clip && !r.description && !r.gone);
  const gone = results.filter((r) => r.gone);
  console.error(
    `triage: ${fixed.length} redescribed (${fixed.filter((r) => r.clip).length} re-cut), ` +
    `${stuck.length} still have nothing upstream, ${gone.length} now 404`,
  );
  for (const g of gone) console.error(`  - 404: ${g.entry.repo} (${g.entry.name})`);

  const byName = new Map(fixed.map((r) => [r.entry.name, r]));
  for (const p of registry.plugins) {
    const r = byName.get(p.name);
    if (!r) continue;
    p.description = r.description;
    // A re-cut only drops a broken tail, so the row keeps its tags, including
    // ones a contributor set by hand.
    if (!r.clip) p.tags = tagsFor(`${p.repo} ${r.description}`);
  }

  if (REPORT) {
    writeFileSync(REPORT, `${JSON.stringify(results.map((r) => ({
      repo: r.entry.repo, name: r.entry.name, was: r.was, now: r.description ?? null, gone: r.gone,
    })), null, 2)}\n`);
  }
  if (!DRY) {
    write("data/plugins.json", { ...registry, updated: TODAY, plugins: registry.plugins.map(ordered) });
    console.error(`triage: rewrote data/plugins.json, ${fixed.length} description(s) re-derived`);
  } else {
    console.error("triage: --dry-run, nothing written");
  }
  process.exit(0);
}

// --- mode: drain the queue --------------------------------------------------

const takenNames = new Set(registry.plugins.map((p) => p.name.toLowerCase()));
const listed = new Set(registry.plugins.map((p) => p.repo.toLowerCase()));
const alreadyRejected = new Map(rejectedFile.rejected.map((r) => [r.repo.toLowerCase(), r]));
let recheckedRejections = 0;

// A package.json carried over verbatim from someone else's plugin proves the
// other author's plugin, not this repo. deepseek-ai/dsh-superagent-prototype
// showed it: published 2026-10-31 with no `repository` field, so
// vendoredFrom() had nothing to read, and a dry run over the original and
// twelve repos named after it admitted seven that carry its package.json word
// for word -- mirrors, an archive, sandboxes -- one of them under the
// original's name, which left the original a suffixed one. The words are the
// tell: a description is the author's, and the same description from a
// different owner is a copy of whoever was listed first (the drain runs in
// star order, so within a pass that is the most-starred). Same owner is one
// author reusing their own text and stays allowed. Short, generic lines
// ("A dsh plugin") would collide by accident, so only a description at least
// COPY_MIN_WIDTH wide counts as a fingerprint. Rows already listed are not
// re-judged here: 185 descriptions were shared across repos on main on
// 2026-11-02, some by one owner, some forks.
const COPY_MIN_WIDTH = 48;
const ownerOf = (repo) => repo.split("/")[0].toLowerCase();
const textOwner = new Map();
const claimText = (row) => {
  if (!row.description || displayWidth(row.description) < COPY_MIN_WIDTH) return;
  if (!textOwner.has(row.description)) textOwner.set(row.description, row);
};
for (const p of registry.plugins) claimText(p);
let copies = 0;

const queue = candidatesFile.candidates.filter((c) => !listed.has(c.repo.toLowerCase())).slice(0, LIMIT);
console.error(`triage: ${queue.length} candidate(s) to decide`);

// Owners whose repos are one generated template with the name swapped (rule 2
// of the spam gate). Rejected without a recheck, new repos included.
const TEMPLATE_OWNERS = new Map([
  // 2026-12-27: 56 listed rows removed and 70 queued repos rejected. Two of the
  // repos, opened and compared, share their scaffold and differ in a handful of
  // lint rules; the maintainer decided.
  ["meliodasya", "one generated template published as 126 plugins; template spam"],
]);
const templateOwner = (repo) => TEMPLATE_OWNERS.get(repo.split("/")[0].toLowerCase());

const decided = await pooled(queue, async (c) => (templateOwner(c.repo)
  ? { candidate: c, repo: c.repo, verdict: "reject", reason: templateOwner(c.repo) }
  : { candidate: c, ...(await triage(c.repo)) }), "decide");
decided.sort((a, b) => (b.candidate.stars ?? 0) - (a.candidate.stars ?? 0) || a.repo.localeCompare(b.repo));

const admitted = [];
const rejects = [];
const held = [];
const routed = [];
// Rejections that this pass overturned. A repo that was unreadable a week ago
// and proves an install path today is one decision, not two: the reject path
// already re-dates a prior row when the verdict repeats, and this is the
// missing other half. Without it the repo lands in plugins.json while its old
// rejection stays put, and `validate` finds it in both files -- which is how
// BotonJ/dsh-plugin-sentinel and cookiespiggy/deepseek-harness-stair-cookbook
// turned up on 2026-08-25, both rejected on 2026-08-15 for "repo tree
// unreadable at sweep time" with a recheck that came due.
const overturned = new Set();
let refusedByPeers = 0;
let waiting = 0;

for (const d of decided) {
  const c = d.candidate;
  // Another file may prove a different plugin than the one that went unread,
  // so an accept waits too. An expired rejection stays on file, still due.
  if (unread.has(c.repo.toLowerCase())) {
    waiting += 1;
    held.push({ ...c, note: "GitHub would not serve one of its files; the next pass decides" });
    continue;
  }
  // Not a close call a human could decide differently: dsh itself refuses the
  // install on this version. It is a snapshot, like "no install path", so it
  // rechecks -- one widened range and the repo comes back.
  if (d.verdict === "accept" && d.refused) {
    Object.assign(d, { verdict: "reject", reason: refusalReason(d.evidence, d.refused), recheck: true });
    refusedByPeers += 1;
  }
  if (d.verdict === "review") { held.push({ ...c, note: d.reason }); continue; }
  if (d.verdict === "reject") {
    // An expired rejection that fails again is the same verdict, freshly
    // dated — not a second row, and not a candidate left in the queue for a
    // human who would reach the same conclusion.
    const prior = alreadyRejected.get(c.repo.toLowerCase());
    if (prior) {
      prior.reason = d.reason;
      prior.date = TODAY;
      if (d.recheck) prior.recheckAfter = addDays(TODAY, RECHECK_DAYS);
      recheckedRejections += 1;
      continue;
    }
    rejects.push({
      repo: c.repo,
      reason: d.reason,
      date: TODAY,
      ...(d.recheck ? { recheckAfter: addDays(TODAY, RECHECK_DAYS) } : {}),
    });
    continue;
  }

  // Precedence: what the package says it is, then what the repo advertises,
  // then the README's first real line. All three are the author's own words.
  const description = cleanDescription(d.pkgDesc ?? d.facts?.pkgDesc)
    ?? cleanDescription(c.description)
    ?? cleanDescription(d.facts?.readmeLede);
  if (!description) {
    // Nothing upstream to copy, and this registry does not write one.
    held.push({ ...c, note: "install path proven, but no usable description upstream" });
    continue;
  }
  const original = textOwner.get(description);
  if (original && ownerOf(original.repo) !== ownerOf(c.repo)) {
    // The first listing usually is the original, but not always: a copy can
    // reach the queue before the repo it copied. More stars than the listed
    // row is the one cheap hint of that, and a human settles it.
    if ((c.stars ?? 0) > (original.stars ?? 0)) {
      held.push({ ...c, note: `same description as ${original.repo}, listed first but with fewer stars: which is the original?` });
      continue;
    }
    copies += 1;
    const reason = `a copy: its description is ${original.repo}'s word for word, and the install path proves that plugin, not this repo`;
    const prior = alreadyRejected.get(c.repo.toLowerCase());
    if (prior) {
      Object.assign(prior, { reason, date: TODAY, recheckAfter: addDays(TODAY, RECHECK_DAYS) });
      recheckedRejections += 1;
    } else {
      rejects.push({ repo: c.repo, reason, date: TODAY, recheckAfter: addDays(TODAY, RECHECK_DAYS) });
    }
    continue;
  }
  // A row the themes registry sent back has been opened by a human over there
  // and found to be a plugin wearing a skin's name. Routing it again by that
  // name would bounce it between the two queues forever.
  const sentBack = (c.sources ?? []).includes("routed-from-themes");
  if (!sentBack && isTheme(c.repo, description)) {
    // Routing is a decision too. A rejection on file -- three rc.2 peer-gate
    // refusals re-read on 2026-11-02 -- is superseded by it, or the repo sits
    // in the queue and in rejected.json at once and `validate` fails.
    if (alreadyRejected.has(c.repo.toLowerCase())) overturned.add(c.repo.toLowerCase());
    routed.push({ ...c, note: "looks like a theme; belongs in awesome-dsh-themes" });
    continue;
  }

  // Admitted, so any rejection on file for this repo has been overturned.
  if (alreadyRejected.has(c.repo.toLowerCase())) overturned.add(c.repo.toLowerCase());

  // A skill proves itself through frontmatter, whatever the file is called:
  // `SKILL.md#frontmatter` for the directory lane, `<name>.md#frontmatter` for
  // the flat one. Keying on the filename alone filed every flat skill as a
  // "plugin".
  const category = d.evidence.endsWith("#frontmatter") ? "skill" : "plugin";
  // A candidate's `npm` is whichever search hit named this repo, and in a
  // monorepo that is often a sibling of the package proven here: on
  // 2026-11-03, 64 of 242 nested admissions paired one package's path with
  // another's npm name, so the card would install B under A's description.
  // Keep it only when the manifest this row was proven from declares that
  // exact name; npm-check --adopt fills in the right one from the row's path.
  const provenName = d.pkgName ?? d.facts?.pkgName ?? null;
  const row = ordered({
    name: nameFor(c.repo, takenNames),
    repo: c.repo,
    path: d.path,
    description,
    category,
    official: false,
    added: TODAY,
    lastVerified: TODAY,
    verifiedAgainst: DSH_VERSION,
    status: "verified",
    evidence: d.evidence,
    npm: c.npm && c.npm === provenName ? c.npm : undefined,
    stars: c.stars,
    starsUpdated: c.stars === undefined ? undefined : TODAY,
    tags: tagsFor(`${c.repo} ${description}`),
  });
  admitted.push(row);
  claimText(row);
}

console.error([
  `triage: ${admitted.length} admitted, ${rejects.length} rejected,`,
  `${refusedByPeers} refused by dsh ${DSH_VERSION}'s install gate, ${copies} copies of a listed plugin,`,
  `${recheckedRejections} rejection(s) re-dated,`,
  `${overturned.size} rejection(s) overturned,`,
  `${held.length} held for review${waiting ? ` (${waiting} only because a file would not load)` : ""}, ${routed.length} routed to themes (api ${apiCalls})`,
].join(" "));

if (REPORT) {
  writeFileSync(REPORT, `${JSON.stringify({ admitted, rejects, held, routed }, null, 2)}\n`);
  console.error(`triage: wrote ${REPORT}`);
}

if (DRY) {
  console.error("triage: --dry-run, nothing written");
  process.exit(0);
}

const nextPlugins = [...registry.plugins, ...admitted];
write("data/plugins.json", { ...registry, updated: TODAY, plugins: nextPlugins });
write("data/rejected.json", {
  ...rejectedFile,
  updated: rejects.length ? TODAY : rejectedFile.updated,
  rejected: [...rejectedFile.rejected, ...rejects]
    .filter((r) => !overturned.has(r.repo.toLowerCase()))
    .sort((a, b) => a.repo.localeCompare(b.repo)),
});
// What stays in the queue is what a machine should not have decided: the
// close calls, the theme routing, and the entries with nothing to quote.
write("data/candidates.json", {
  updated: TODAY,
  candidates: [...held, ...routed].sort((a, b) => a.repo.localeCompare(b.repo)),
});

// The routing had no receiving end. Every sweep since 2026-08-15 has said
// "N routed to themes" and then left them sitting in this repo's queue, where
// the next run re-decides them and routes them again -- a finding printed
// daily and acted on never. awesome-dsh-themes reads this file off
// raw.githubusercontent, which costs no API budget, so the handoff is a fact
// on disk rather than a line in a log. Repos accumulate: a theme dropped here
// stays until the sibling has decided it, and the sibling is what decides.
const routedFile = (() => {
  try { return read("data/routed-to-themes.json"); } catch { return { repos: [] }; }
})();
const routedKnown = new Map((routedFile.repos ?? []).map((r) => [r.repo.toLowerCase(), r]));
// The sibling sent these back, so they are no longer routed there.
for (const c of queue) {
  if ((c.sources ?? []).includes("routed-from-themes")) routedKnown.delete(c.repo.toLowerCase());
}
for (const c of routed) {
  if (routedKnown.has(c.repo.toLowerCase())) continue;
  routedKnown.set(c.repo.toLowerCase(), {
    repo: c.repo,
    description: c.description ?? undefined,
    stars: c.stars,
    routed: TODAY,
    note: c.note,
  });
}
write("data/routed-to-themes.json", {
  _comment: "Repos this registry decided belong to dshworks/awesome-dsh-themes, not here. "
    + "Written by scripts/triage.mjs; read by the sibling repo's discover step as a source. "
    + "A row stays after the sibling admits it -- this file records the routing decision, "
    + "not the sibling's queue.",
  updated: TODAY,
  count: routedKnown.size,
  repos: [...routedKnown.values()].sort((a, b) => a.repo.localeCompare(b.repo)),
});
console.error(`triage: ${routedKnown.size} repo(s) on the themes routing list`);

// Keep the published coverage figure honest between sweeps.
//
// `decided` is written by discover.mjs as `topicRepos ∩ (listed ∪ rejected)`,
// and only discover holds `topicRepos`, so it was a snapshot that went stale
// the moment this script ran: today it said 9,987/11,011 — 91% — while triage
// had since decided another 941, making it 99%. Understating our own coverage
// is the safe direction to be wrong in, but it is still wrong, and the README
// prints it as a headline.
//
// Every candidate carrying `github-topic` came from that sweep, so deciding
// one moves the numerator by exactly one. Seeds and npm-search finds do not
// count: they were never in the topic denominator.
const queuedBefore = new Map(queue.map((c) => [c.repo.toLowerCase(), c]));
const fromTopic = (repo) =>
  (queuedBefore.get(repo.toLowerCase())?.sources ?? []).includes("github-topic");
// An overturned rejection was already decided -- discover counts every row
// in rejected.json, expired or not -- so admitting it moves no numerator.
// Counting it anyway is how the 2026-09-29 drain, which requeued 1,404
// expired rejections and overturned 232, read 19,059 decided of 18,931.
const decidedNow = [...admitted, ...rejects]
  .filter((row) => fromTopic(row.repo) && !overturned.has(row.repo.toLowerCase())).length;
// What stayed behind is knowable exactly, so count it rather than subtract it:
// a queue that grew since the sweep made `queued - decidedNow` drift below the
// rows actually sitting there, and `queued: 0` next to a queue holding 151
// undecided repos is the same lie as a 100% denominator.
const stillQueued = [...held, ...routed].filter((c) => (c.sources ?? []).includes("github-topic")).length;
if (decidedNow) {
  try {
    const coverage = read("data/coverage.json");
    const raw = coverage.decided + decidedNow;
    const decided = Math.min(raw, coverage.unique);
    write("data/coverage.json", { ...coverage, decided, queued: stillQueued });
    console.error(`triage: coverage ${coverage.decided} -> ${decided} of ${coverage.unique}, ${stillQueued} still queued`);
    // The numerator outrunning the denominator is not a rounding artifact: it
    // means `unique` is older than the registry. Clamping silently is how a
    // stale sweep becomes a published 100%, so say it out loud.
    if (raw > coverage.unique) {
      console.error(`triage: WARNING coverage denominator is stale — decided ${raw} exceeds the ${coverage.measured} sweep's ${coverage.unique}; re-run \`npm run discover\` before publishing`);
    }
  } catch {
    // No sweep has run yet; there is no figure to keep honest.
  }
}
console.error(`triage: registry ${registry.plugins.length} -> ${nextPlugins.length}`);
