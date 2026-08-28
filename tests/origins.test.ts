import { test } from "node:test";
import assert from "node:assert/strict";
import { cookieKeepClause, grantsForUrl, hostMatchesAllow, isGranted, normalizeOrigin, validateGrant } from "../src/origins.ts";

test("normalizeOrigin strips scheme, path, port and stray dots", () => {
  assert.equal(normalizeOrigin("https://mail.google.com/inbox?a=1#x"), "mail.google.com");
  assert.equal(normalizeOrigin("HTTP://Example.COM:8443/"), "example.com");
  assert.equal(normalizeOrigin(".github.com."), "github.com");
  assert.equal(normalizeOrigin("  github.com  "), "github.com");
});

test("normalizeOrigin rejects what is not a host", () => {
  for (const bad of ["", "   ", "https://", "/just/a/path", "a b.com", "under_score.com", "wild%card.com"]) {
    assert.equal(normalizeOrigin(bad), null, `expected ${JSON.stringify(bad)} to be rejected`);
  }
});

test("a grant covers the domain and its subdomains, and nothing that merely ends similarly", () => {
  const allow = ["google.com"];
  for (const yes of ["google.com", ".google.com", "mail.google.com", ".mail.google.com", "a.b.google.com"]) {
    assert.equal(hostMatchesAllow(yes, allow), true, `${yes} should match`);
  }
  for (const no of ["notgoogle.com", "google.com.evil.com", "google.co", "evilgoogle.com", ""]) {
    assert.equal(hostMatchesAllow(no, allow), false, `${no} should NOT match`);
  }
});

test("grantsForUrl names which grant a page is using", () => {
  assert.deepEqual(grantsForUrl("https://mail.google.com/x", ["google.com", "github.com"]), ["google.com"]);
  assert.deepEqual(grantsForUrl("https://example.org", ["google.com"]), []);
  assert.equal(isGranted("https://github.com/a/b", ["github.com"]), true);
  assert.equal(isGranted("https://github.com.evil.com", ["github.com"]), false);
});

test("cookieKeepClause drops entries carrying SQL LIKE wildcards", () => {
  // A `%` in an unescaped LIKE pattern would widen the keep-set to everything — the exact
  // failure that turns an origin grant back into a whole-identity grant.
  const { sql, params } = cookieKeepClause(["%", "_", "github.com"]);
  assert.equal(params.length, 2, "only the real host should produce parameters");
  assert.deepEqual(params, ["github.com", "%.github.com"]);
  assert.equal(sql, "(host_key = ? OR host_key LIKE ?)");
});

test("cookieKeepClause with no usable entries keeps nothing", () => {
  const { sql, params } = cookieKeepClause([]);
  assert.equal(sql, "0");
  assert.deepEqual(params, []);
});

test("a grant must be a real site, not a registry", () => {
  // `com` as a grant would match `%.com` — i.e. the user's bank, mail and everything else
  // in the jar. A bare word like `githubcom` matches nothing and reads as a working grant.
  for (const bad of ["com", "co.uk", "io", "githubcom", "github.io", "vercel.app"]) {
    const v = validateGrant(bad);
    assert.equal(v.ok, false, `${bad} should be refused as a grant`);
  }
  for (const good of ["github.com", "mail.google.com", "example.co.uk", "myapp.vercel.app", "localhost"]) {
    const v = validateGrant(good);
    assert.equal(v.ok, true, `${good} should be accepted`);
  }
});

test("a refused grant never reaches the cookie filter", () => {
  const { sql, params } = cookieKeepClause(["com", "github.com"]);
  assert.deepEqual(params, ["github.com", "%.github.com"]);
  assert.equal(sql, "(host_key = ? OR host_key LIKE ?)");
});
