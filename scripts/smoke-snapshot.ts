// End-to-end proof on a real machine: does the copied jar actually decrypt?
//
// This is the one thing unit tests cannot answer. The whole design rests on launching the
// user's OWN browser binary with Playwright's keyring-defeating default args removed; if
// either half is wrong the browser starts perfectly and is simply signed out of
// everything, which looks like a website problem rather than a bug here.
//
//   node --import tsx scripts/smoke-snapshot.ts [domain]
//
// Opens a real browser window, checks one granted site, then closes and deletes the copy.
// Prints no cookie values — only counts and whether decryption produced plausible ones.

import { rmSync } from "node:fs";
import { existsSync } from "node:fs";
import { resolveBrowser } from "../src/detect.ts";
import { lastUsedProfile, snapshotProfile } from "../src/snapshot.ts";
import { openSession, closeSession } from "../src/session.ts";
import { snapshotPage } from "../src/page.ts";

const domain = process.argv[2] || "github.com";

const r = resolveBrowser(null);
if (!r.ok) { console.error("REFUSED:", r.error); process.exit(1); }
const { browser, dataDir } = r.value;

const dest = `/tmp/pi-passport-smoke-${process.pid}`;
console.log(`source profile: ${dataDir} (${lastUsedProfile(dataDir)})`);
console.log(`granting:       ${domain}`);

const snap = await snapshotProfile({ browser, sourceDir: dataDir, destDir: dest, allow: [domain] });
console.log(`cookies:        ${snap.cookiesBefore} in the real profile → ${snap.cookiesKept} in the copy`);
console.log(`empty grants:   ${snap.emptyGrants.length ? snap.emptyGrants.join(", ") : "(none)"}`);
if (snap.cookiesKept === 0) { console.error("nothing to test with — not signed in to that domain"); rmSync(dest, { recursive: true, force: true }); process.exit(1); }
if (snap.cookiesKept >= snap.cookiesBefore) { console.error("FAIL: the filter kept everything"); process.exit(1); }

let ok = false;
try {
  const session = await openSession({ allow: [domain], snapshotDir: dest });
  console.log("browser:        launched on the copy");

  // Playwright returns cookie values from the browser, so a non-empty value here means
  // the OS keyring handed over the key and Chromium decrypted the jar.
  const cookies = await session.context.cookies(`https://${domain}`);
  const withValues = cookies.filter((c) => c.value && c.value.length > 0);
  console.log(`decryption:     ${withValues.length}/${cookies.length} cookies came back with readable values`);

  await session.page.goto(`https://${domain}`, { waitUntil: "domcontentloaded", timeout: 45_000 });
  const page = await snapshotPage(session.page);
  // GitHub stamps the signed-in account into a meta tag; other sites won't have it, so
  // fall back to the crude but universal signal.
  const login = await session.page.evaluate(() =>
    document.querySelector('meta[name="user-login"]')?.getAttribute("content") ?? null);
  const looksSignedOut = /\bSign in\b/i.test(page.text.slice(0, 2000)) && !login;

  console.log(`page:           ${page.title.slice(0, 70)}`);
  console.log(`elements:       ${page.elements.length} interactive`);
  console.log(`signed in as:   ${login ?? (looksSignedOut ? "NOT SIGNED IN" : "(no explicit marker; check the window)")}`);
  ok = withValues.length > 0 && !looksSignedOut;
} finally {
  await closeSession();
}

console.log(`snapshot wiped: ${!existsSync(dest)}`);
console.log(ok ? "\nPASS — the copied session decrypted and carried the login." : "\nFAIL — see above.");
process.exit(ok ? 0 : 1);
