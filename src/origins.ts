// The allow-list: which sites the agent is allowed to be you on.
//
// This is the whole difference between this extension and "point the agent at your
// profile". Consent here is per-origin, not per-identity: saying yes to github.com must
// not also hand over the Gmail session sitting in the same cookie jar. The list is
// enforced where it can't be argued with — by deleting the other rows out of the copied
// cookie database before any browser opens it — so a page the agent visits cannot reach a
// session that was never granted, however the model is talked into behaving.
//
// Chromium stores a cookie's scope in `host_key`: `github.com` for a host-only cookie and
// `.github.com` for a domain cookie covering subdomains. An allow entry is a registrable
// domain and covers both, plus any subdomain — `google.com` grants `mail.google.com`,
// because that is what a person means when they say "let it use my Google account", and
// splitting hairs below the registrable domain would just produce a login that half works.

/**
 * Reduce user input to a bare host: `https://mail.google.com/inbox` → `mail.google.com`.
 * Returns null for anything that isn't usable as a host (empty, a bare scheme, a path).
 */
export function normalizeOrigin(input: string): string | null {
  let s = String(input ?? "").trim().toLowerCase();
  if (!s) return null;
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, ""); // scheme
  s = s.split("/")[0]!.split("?")[0]!.split("#")[0]!; // path/query/fragment
  s = s.replace(/:\d+$/, ""); // port
  s = s.replace(/^\.+/, "").replace(/\.+$/, ""); // stray dots
  if (!s) return null;
  // A host is labels joined by dots, or a bare IPv4/localhost. Reject anything with
  // characters that can't appear in one — it's a typo, and a typo that silently matches
  // nothing is worse than a refusal.
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(s)) return null;
  return s;
}

// Suffixes that are registries, not sites. Granting one would hand over every cookie
// beneath it — `com` covers your bank, `co.uk` covers most of Britain — so they are
// refused as grants outright. This is a footgun list, not a full public-suffix list:
// catching the ones a person might plausibly type by mistake is the whole job, and
// shipping a megabyte of PSL to do it would be worse than the problem.
const REGISTRY_SUFFIXES = new Set([
  "com", "net", "org", "edu", "gov", "mil", "int", "io", "co", "ai", "app", "dev", "me",
  "info", "biz", "xyz", "online", "site", "shop", "cloud", "tech",
  "co.uk", "org.uk", "me.uk", "ac.uk", "gov.uk",
  "com.au", "net.au", "org.au", "co.nz", "co.za", "co.jp", "or.jp", "ne.jp",
  "com.br", "com.mx", "com.ar", "co.in", "com.cn", "com.sg", "com.tr",
  "github.io", "gitlab.io", "vercel.app", "netlify.app", "pages.dev", "workers.dev",
  "herokuapp.com", "firebaseapp.com", "web.app", "s3.amazonaws.com", "blogspot.com",
]);

/**
 * Is this host acceptable as an allow-list ENTRY?
 *
 * Stricter than being a well-formed host, because an entry is a grant and a grant is
 * matched by suffix. A single label (`com`, or the typo `githubcom`) either covers a whole
 * registry or covers nothing; a known registry suffix covers a whole registry. Both are
 * refused rather than accepted-and-ignored — a grant that silently matches everything is
 * the worst outcome this package can produce, and a grant that silently matches nothing
 * sends someone hunting through a login page for a bug that is a typo.
 *
 * `localhost` is the deliberate exception: it is one label, it is a real thing people
 * develop against, and it is not a registry.
 */
export function validateGrant(input: string): { ok: true; host: string } | { ok: false; reason: string } {
  const host = normalizeOrigin(input);
  if (!host) return { ok: false, reason: "not a usable domain" };
  if (host === "localhost") return { ok: true, host };
  // Registry check first: `com` and `io` are also single-label, and being told "needs to
  // be a full domain" when the real problem is "that would grant your whole cookie jar"
  // teaches the wrong lesson about what went wrong.
  if (REGISTRY_SUFFIXES.has(host)) {
    return { ok: false, reason: `"${host}" is a registry suffix — granting it would cover every site under it` };
  }
  if (!host.includes(".")) {
    return { ok: false, reason: "needs to be a full domain, like example.com" };
  }
  return { ok: true, host };
}

/**
 * Does a cookie's `host_key` fall under `allow`?
 *
 * Leading dots are stripped before comparison, and a match is either the exact host or a
 * dot-anchored suffix — so `google.com` covers `mail.google.com` but never `notgoogle.com`.
 */
export function hostMatchesAllow(hostKey: string, allow: readonly string[]): boolean {
  const h = String(hostKey ?? "").trim().toLowerCase().replace(/^\.+/, "");
  if (!h) return false;
  return allow.some((raw) => {
    const a = String(raw ?? "").trim().toLowerCase().replace(/^\.+/, "");
    if (!a) return false;
    return h === a || h.endsWith(`.${a}`);
  });
}

/** The subset of `allow` a URL is covered by, for reporting which grant a page is using. */
export function grantsForUrl(url: string, allow: readonly string[]): string[] {
  const host = normalizeOrigin(url);
  if (!host) return [];
  return allow.filter((a) => hostMatchesAllow(host, [a]));
}

/** Is this URL one the session carries a granted session for? */
export function isGranted(url: string, allow: readonly string[]): boolean {
  return grantsForUrl(url, allow).length > 0;
}

/**
 * Build the SQL fragment that keeps only allowed rows.
 *
 * Written as parameterised `host_key = ? OR host_key LIKE ?` pairs rather than string
 * interpolation: host values come from a config file a person edits by hand, and a stray
 * quote in there must not be able to rewrite the delete that enforces consent.
 */
export function cookieKeepClause(allow: readonly string[]): { sql: string; params: string[] } {
  const clauses: string[] = [];
  const params: string[] = [];
  for (const raw of allow) {
    // Through validateGrant, not a hand-rolled trim, and not the looser normalizeOrigin:
    // it rejects values carrying SQL LIKE wildcards (`%`, `_`), which in an unescaped
    // pattern would widen the keep-set far past what was granted, AND registry suffixes,
    // which would widen it just as far while looking like an ordinary domain. Anything
    // that does not validate is dropped rather than trusted.
    const v = validateGrant(raw);
    if (!v.ok) continue;
    const a = v.host;
    // Exact host-only cookie, plus `%.a` — which covers the dot-prefixed domain cookie
    // (`%` matching empty), any subdomain, and any dotted subdomain form.
    clauses.push("(host_key = ? OR host_key LIKE ?)");
    params.push(a, `%.${a}`);
  }
  if (clauses.length === 0) return { sql: "0", params: [] };
  return { sql: clauses.join(" OR "), params };
}
