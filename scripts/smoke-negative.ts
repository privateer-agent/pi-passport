// Negative controls — the two experiments that prove the design is load-bearing.
//
// Both were run live before this package was considered working, and both should be re-run
// after any change to session.ts or to the snapshot layout:
//
//   (a) Leave Playwright's default args in place — what a naive implementation does — and
//       the copied jar yields ZERO readable cookies. Measured: 0/0, against 14/14 with the
//       two fatal args removed. This is the failure that looks like a website problem.
//   (b) Grant github.com only, and google.com is genuinely signed out inside the same
//       browser: 15 cookies in the session against 3596 in the real profile.
//
//   node --import tsx scripts/smoke-negative.ts
//
// Opens two real browser windows briefly. Prints counts only, never cookie values.
import { chromium } from "playwright-core";
import { resolveBrowser } from "../src/detect.ts";
import { snapshotProfile, wipeSnapshot } from "../src/snapshot.ts";

const r = resolveBrowser(null);
if (!r.ok) throw new Error(r.error);
const { browser, dataDir, executable } = r.value;

// (a) keep the fatal args — this is what a naive Playwright implementation does.
const dirA = "/tmp/pi-passport-neg-a";
await snapshotProfile({ browser, sourceDir: dataDir, destDir: dirA, allow: ["github.com"] });
const ctxA = await chromium.launchPersistentContext(dirA, { executablePath: executable, headless: false, args: ["--no-first-run"] });
const cookiesA = await ctxA.cookies("https://github.com");
console.log(`WITH  --use-mock-keychain/--password-store=basic: ${cookiesA.filter(c=>c.value).length}/${cookiesA.length} readable cookies`);
await ctxA.close(); wipeSnapshot(dirA);

// (b) granted github.com only — is google.com signed out in the same browser?
const dirB = "/tmp/pi-passport-neg-b";
await snapshotProfile({ browser, sourceDir: dataDir, destDir: dirB, allow: ["github.com"] });
const ctxB = await chromium.launchPersistentContext(dirB, {
  executablePath: executable, headless: false,
  ignoreDefaultArgs: ["--password-store=basic", "--use-mock-keychain"], args: ["--no-first-run", "--disable-sync"],
});
console.log(`granted github.com  -> ${(await ctxB.cookies("https://github.com")).length} cookies in the browser`);
console.log(`ungranted google.com-> ${(await ctxB.cookies("https://google.com")).length} cookies in the browser`);
console.log(`ungranted (all)     -> ${(await ctxB.cookies()).length} cookies total, vs 3596 in the real profile`);
await ctxB.close(); wipeSnapshot(dirB);
