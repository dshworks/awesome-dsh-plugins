import assert from "node:assert/strict";
import { test } from "node:test";
import { settle, suspect } from "./gone.mjs";

const TODAY = "2026-12-28", known = new Set(["a/was-gone"]);
const row = (over) => ({ repo: "a/b", status: "verified", evidence: "package.json#dsh.bundle", starsUpdated: TODAY, ...over });

test("a repo is suspect only after a week of misses", () => {
  assert.equal(suspect(row({ starsUpdated: "2026-12-22" }), TODAY, known), null);
  assert.equal(suspect(row({ starsUpdated: "2026-12-21" }), TODAY, known), "gone?");
  assert.equal(suspect(row({ starsUpdated: undefined }), TODAY, known), null);
  assert.equal(suspect(row({ starsUpdated: "2026-01-01", official: true }), TODAY, known), null);
});

test("only a 404 marks it, and the unreadable receipt goes with it", () => {
  for (const status of [0, 200, 403, 451, 500, 503]) {
    const r = row({ starsUpdated: "2026-12-01" });
    assert.equal(settle(r, "gone?", status), null);
    assert.equal(r.status, "verified");
    assert.ok(r.evidence);
  }
  const r = row({ starsUpdated: "2026-12-01" });
  assert.equal(settle(r, "gone?", 404), "gone");
  assert.equal(r.status, "broken");
  assert.equal("evidence" in r, false);
});

test("a repo that came back is unverified, not verified", () => {
  const r = row({ repo: "A/was-gone", status: "broken", evidence: undefined });
  assert.equal(suspect(r, TODAY, known), "back?");
  assert.equal(settle(r, "back?", 404), null);
  assert.equal(settle(r, "back?", 200), "back");
  assert.equal(r.status, "unverified");
});

test("a row somebody marked broken for another reason is left alone", () => {
  assert.equal(suspect(row({ status: "broken" }), TODAY, known), null);
});
