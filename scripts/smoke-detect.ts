// Live detection against this machine. Prints what would be used; touches nothing.
import { detectDefaultChromium, resolveBrowser, browserLabel } from "../src/detect.ts";
import { lastUsedProfile, cookieDbPath, profileIsLocked } from "../src/snapshot.ts";

const detected = detectDefaultChromium();
console.log("default browser:", detected ?? "(none/unsupported)");
const r = resolveBrowser(null);
if (!r.ok) { console.log("REFUSED:", r.error); process.exit(0); }
const { browser, dataDir, executable } = r.value;
const profile = lastUsedProfile(dataDir);
console.log(`resolved:   ${browserLabel(browser)}`);
console.log(`data dir:   ${dataDir}`);
console.log(`executable: ${executable}`);
console.log(`active profile: ${profile}  (Default would have been ${profile === "Default" ? "right" : "WRONG"})`);
console.log(`cookie db:  ${cookieDbPath(dataDir, profile) ?? "(none)"}`);
console.log(`locked:     ${profileIsLocked(dataDir, profile)}`);
