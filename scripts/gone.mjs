#!/usr/bin/env node
// Mark rows whose repository is gone, and unmark the ones that came back.
//
// Until 2026-12-28 this was a hand count: data/gone.json said 102 from
// 2026-08-28 on, while stars.mjs printed "2520 repo(s) not found" on every run
// and nobody acted on it. Those rows still read `verified`.
//
// One 404 is an observation, not a verdict, so a row needs both:
//   1. stars.mjs has not resolved it for GONE_AFTER_DAYS. It runs several times
//      a day and stamps `starsUpdated` on every repo it can read, so an old
//      stamp is a week of misses, over GraphQL.
//   2. GET /repos/{owner}/{repo} answers 404 now. Any other answer (403, 451,
//      5xx, a timeout) changes nothing.
// The row is kept with status `broken` and loses its evidence: that link is a
// receipt nobody can open any more. A row that resolves again goes back to
// `unverified`, and `triage.mjs --prove --repo=` can restore its proof.
//
// Usage: node scripts/gone.mjs [--dry-run] [--limit 300]   (needs gh auth)
// Run it after stars.mjs. The limit keeps a scheduled run inside the Actions
// token's hourly budget; what it leaves is taken by the next run.

import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const GONE_AFTER_DAYS = 7;
const lc = (s) => s.toLowerCase();
const daysBetween = (from, to) => (Date.parse(to) - Date.parse(from)) / 864e5;

/**
 * What a row needs next: "gone?" and "back?" want a REST answer, null wants
 * nothing. `known` holds the repos of data/gone.json in lower case: a row marked
 * `broken` for any other reason is not this script's to unmark.
 */
export function suspect(row, today, known) {
  if (row.official || !row.starsUpdated) return null;
  const age = daysBetween(row.starsUpdated, today);
  if (row.status === "broken") return known.has(lc(row.repo)) && age <= 1 ? "back?" : null;
  return age >= GONE_AFTER_DAYS ? "gone?" : null;
}

/** Apply one REST status to a suspect row. Returns "gone", "back" or null. */
export function settle(row, question, httpStatus) {
  if (question === "gone?" && httpStatus === 404) {
    row.status = "broken";
    delete row.evidence;
    return "gone";
  }
  if (question === "back?" && httpStatus === 200) {
    row.status = "unverified";
    return "back";
  }
  return null;
}

const ask = (repo) => new Promise((resolve) => {
  execFile("gh", ["api", "-i", `repos/${repo}`, "--jq", ".id"], { encoding: "utf8", timeout: 30000 }, (_err, stdout) => {
    resolve(Number(/^HTTP\/\S+ (\d{3})/.exec(stdout ?? "")?.[1] ?? 0));
  });
});

async function main() {
  const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
  const argv = process.argv.slice(2);
  const DRY = argv.includes("--dry-run");
  const LIMIT = argv.includes("--limit") ? Number(argv[argv.indexOf("--limit") + 1]) : 300;
  if (!(LIMIT > 0)) throw new Error("--limit wants a positive number");
  const today = new Date().toISOString().slice(0, 10);
  const F = join(ROOT, "data", "plugins.json"), G = join(ROOT, "data", "gone.json");
  const registry = JSON.parse(readFileSync(F, "utf8")), ledger = JSON.parse(readFileSync(G, "utf8"));

  const known = new Set(ledger.repos.map(lc));
  const byRepo = new Map();
  for (const p of registry.plugins) {
    const question = suspect(p, today, known);
    if (question) byRepo.set(lc(p.repo), { repo: p.repo, rows: [...(byRepo.get(lc(p.repo))?.rows ?? []), [p, question]] });
  }
  const all = [...byRepo.values()], queue = all.slice(0, LIMIT), answers = {};
  const gone = [], back = [];
  let next = 0;
  await Promise.all(Array.from({ length: 12 }, async () => {
    while (next < queue.length) {
      const { repo, rows } = queue[next++];
      const status = await ask(repo);
      answers[status] = (answers[status] ?? 0) + 1;
      const verdicts = rows.map(([row, question]) => settle(row, question, status));
      if (verdicts.includes("gone")) gone.push(repo);
      if (verdicts.includes("back")) back.push(repo);
    }
  }));

  const backSet = new Set(back.map(lc));
  ledger.repos = [...new Set([...ledger.repos, ...gone])].filter((r) => !backSet.has(lc(r))).sort((a, b) => a.localeCompare(b));
  ledger.returned.push(...back.sort().map((repo) => ({ repo, backOn: today })));
  ledger.count = ledger.repos.length;
  ledger.checked = today;

  console.log(`gone: ${all.length} suspect repo(s), asked ${queue.length}: ${gone.length} gone, ${back.length} back, ${queue.length - gone.length - back.length} left alone (answers ${JSON.stringify(answers)})`);
  if (all.length > queue.length) console.log(`gone: ${all.length - queue.length} left for the next run (--limit ${LIMIT})`);
  for (const repo of back) console.log(`  back: ${repo} -- re-prove with triage.mjs --prove --repo=${repo}`);
  if (DRY || (!gone.length && !back.length)) return;
  writeFileSync(F, `${JSON.stringify(registry, null, 2)}\n`);
  writeFileSync(G, `${JSON.stringify(ledger, null, 2)}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
