// Which browser is the user's, where its profile lives, and which binary opens it.
//
// Everything here fails CLOSED. A profile we can't confidently attribute to the browser
// the user actually browses is worse than no feature at all: driving the wrong profile
// means acting as the wrong person, silently, with their cookies. So an unrecognized
// default browser, a non-Chromium default, or a pre-release channel all resolve to a
// refusal with a reason — never to "the first Chromium we found on disk".
//
// The channel case deserves its own sentinel. `ChromeBHTML` (Beta) shares a prefix with
// `ChromeHTML` (stable) and `google-chrome-beta.desktop` contains `google-chrome`, so a
// loose prefix/substring match on either platform resolves Beta to stable and then drives
// the STABLE profile — a different account, usually signed into different things. Both
// tables therefore check channels first and stop.

import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export type BrowserKey = "chrome" | "edge" | "brave" | "chromium";

/** Returned when the OS default is a Chromium we recognize but deliberately don't support. */
export const UNSUPPORTED_CHANNEL = "__unsupported_channel__" as const;

/**
 * Returned when the probe itself failed — the command errored, timed out, or wasn't there.
 *
 * Distinct from `null` on purpose, and the distinction is not academic. Both used to
 * collapse into "your default browser is not a supported Chromium browser", which a Chrome
 * user reading it knows to be false, and which sends them looking for a browser problem
 * they do not have. The two answers are "I asked, and it is not a Chromium" and "I could
 * not ask" — and only the second one is worth retrying or working around.
 */
export const DETECTION_FAILED = "__detection_failed__" as const;

export type DetectResult = BrowserKey | typeof UNSUPPORTED_CHANNEL | typeof DETECTION_FAILED | null;

export const CHROMIUM_BROWSERS: readonly BrowserKey[] = ["chrome", "edge", "brave", "chromium"];

/** Injectable command runner so the detection tables are testable off their native OS. */
export type Runner = (file: string, args: string[]) => string;

// Twenty seconds, not five. Measured on macOS: the FIRST `defaults read` of the
// LaunchServices database in a fresh process takes ~5.4s while cfprefsd warms up, and
// every subsequent one takes ~0.25s. A five-second budget therefore fails only on the
// very first probe after launch — the one every real user hits — and fails it by
// reporting the wrong answer rather than an error.
const defaultRunner: Runner = (file, args) =>
  execFileSync(file, args, { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "ignore"] });

// ---------------------------------------------------------------------------
// Default-browser detection
// ---------------------------------------------------------------------------

// Windows UserChoice ProgId prefixes → canonical key. Matched case-insensitively by
// prefix so version suffixes (`ChromeHTML.X`) still resolve.
const WINDOWS_PROGIDS: readonly (readonly [string, BrowserKey])[] = [
  ["chromehtml", "chrome"],
  ["msedgehtm", "edge"],
  ["bravehtml", "brave"],
  ["chromiumhtm", "chromium"],
];

// Checked BEFORE the stable table. ChromeB/D/SS = Beta/Dev/Canary.
const WINDOWS_CHANNEL_PROGIDS: readonly string[] = [
  "chromebhtml", "chromedhtml", "chromesshtml", "chromecanaryhtml",
  "msedgebhtml", "msedgedhtml", "msedgechtml",
  "bravebetahtml", "bravenightlyhtml",
];

// macOS LaunchServices bundle ids. EXACT match, not prefix: `com.google.chrome.beta`
// must never be read as `com.google.chrome`.
const DARWIN_BUNDLES: readonly (readonly [string, BrowserKey])[] = [
  ["com.google.chrome", "chrome"],
  ["com.microsoft.edgemac", "edge"],
  ["com.brave.browser", "brave"],
  ["org.chromium.chromium", "chromium"],
];

const DARWIN_CHANNEL_BUNDLES: readonly string[] = [
  "com.google.chrome.beta", "com.google.chrome.dev", "com.google.chrome.canary",
  "com.microsoft.edgemac.beta", "com.microsoft.edgemac.dev", "com.microsoft.edgemac.canary",
  "com.brave.browser.beta", "com.brave.browser.nightly",
];

const LINUX_DESKTOPS: readonly (readonly [string, BrowserKey])[] = [
  ["google-chrome", "chrome"],
  ["com.google.chrome", "chrome"],
  ["chromium", "chromium"],
  ["brave", "brave"],
  ["microsoft-edge", "edge"],
  ["com.microsoft.edge", "edge"],
  ["msedge", "edge"],
];

const LINUX_CHANNEL_FRAGMENTS: readonly string[] = [
  "google-chrome-beta", "google-chrome-unstable", "google-chrome-canary",
  "com.google.chrome.beta", "com.google.chrome.dev", "com.google.chrome.canary",
  "microsoft-edge-beta", "microsoft-edge-dev", "microsoft-edge-canary",
  "brave-browser-beta", "brave-browser-nightly",
];

/**
 * Pull the bundle id registered for the `https` URL scheme out of a
 * `defaults read …/com.apple.launchservices.secure LSHandlers` dump.
 *
 * Only the entry whose `LSHandlerURLScheme` is `https` counts — a browser registered for
 * some other scheme or a file type is not the default browser. The nested
 * `LSHandlerPreferredVersions` block is stripped first: on macOS 26 it carries a version
 * number rather than the old "-" placeholder, and left in place the role regex matches
 * that number before the real bundle id one level up.
 *
 * Exported for tests — the parse is the fiddly half of macOS detection.
 */
export function parseLaunchServicesHttps(dump: string): string | null {
  const entries: string[] = [];
  let depth = 0;
  let buf: string[] = [];
  for (const ch of dump) {
    if (ch === "{") {
      depth += 1;
      if (depth === 1) { buf = []; continue; }
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) { entries.push(buf.join("")); continue; }
    }
    if (depth >= 1) buf.push(ch);
  }
  for (const entry of entries) {
    let low = entry.toLowerCase();
    if (!/lshandlerurlscheme\s*=\s*"?https"?\s*;/.test(low)) continue;
    low = low.replace(/lshandlerpreferredversions\s*=\s*\{[^}]*\}\s*;/g, "");
    const roles = low.matchAll(/lshandlerrole(?:all|viewer)\s*=\s*"?([a-z0-9.-]+)"?\s*;/g);
    for (const m of roles) {
      if (m[1] !== "-") return m[1];
    }
    return null;
  }
  return null;
}

function detectDarwin(run: Runner): DetectResult {
  let dump: string;
  try {
    dump = run("defaults", ["read", "com.apple.LaunchServices/com.apple.launchservices.secure", "LSHandlers"]);
  } catch {
    return DETECTION_FAILED;
  }
  const bundle = parseLaunchServicesHttps(dump);
  if (!bundle) return null; // no https handler recorded → Safari is still the implicit default
  if (DARWIN_CHANNEL_BUNDLES.includes(bundle)) return UNSUPPORTED_CHANNEL;
  for (const [id, key] of DARWIN_BUNDLES) if (bundle === id) return key;
  return null;
}

function detectWindows(run: Runner): DetectResult {
  let out: string;
  try {
    out = run("reg", [
      "query",
      "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice",
      "/v",
      "ProgId",
    ]);
  } catch {
    return DETECTION_FAILED;
  }
  const m = /ProgId\s+REG_SZ\s+(\S+)/i.exec(out);
  const progId = (m?.[1] ?? "").toLowerCase();
  if (!progId) return null;
  for (const chan of WINDOWS_CHANNEL_PROGIDS) if (progId.startsWith(chan)) return UNSUPPORTED_CHANNEL;
  for (const [prefix, key] of WINDOWS_PROGIDS) if (progId.startsWith(prefix)) return key;
  return null;
}

function detectLinux(run: Runner): DetectResult {
  let out = "";
  try {
    out = run("xdg-settings", ["get", "default-web-browser"]).trim().toLowerCase();
  } catch {
    return DETECTION_FAILED;
  }
  if (!out) return null;
  for (const frag of LINUX_CHANNEL_FRAGMENTS) if (out.includes(frag)) return UNSUPPORTED_CHANNEL;
  for (const [frag, key] of LINUX_DESKTOPS) if (out.includes(frag)) return key;
  return null;
}

/**
 * The canonical key of the user's default Chromium browser.
 *
 * `null` means the default is non-Chromium (Safari, Firefox, Arc) or undeterminable;
 * `UNSUPPORTED_CHANNEL` means it's a Beta/Dev/Canary build whose profile lives somewhere
 * these tables don't resolve. Callers must treat both as refusals with distinct messages.
 */
export function detectDefaultChromium(
  platform: NodeJS.Platform = process.platform,
  run: Runner = defaultRunner,
): DetectResult {
  if (platform === "win32") return detectWindows(run);
  if (platform === "darwin") return detectDarwin(run);
  return detectLinux(run);
}

// ---------------------------------------------------------------------------
// Where the profile and the binary live
// ---------------------------------------------------------------------------

const PROFILE_PARTS: Record<BrowserKey, { mac: string[]; win: string[]; linux: string }> = {
  chrome: { mac: ["Google", "Chrome"], win: ["Google", "Chrome", "User Data"], linux: "google-chrome" },
  edge: { mac: ["Microsoft Edge"], win: ["Microsoft", "Edge", "User Data"], linux: "microsoft-edge" },
  brave: {
    mac: ["BraveSoftware", "Brave-Browser"],
    win: ["BraveSoftware", "Brave-Browser", "User Data"],
    linux: "BraveSoftware/Brave-Browser",
  },
  chromium: { mac: ["Chromium"], win: ["Chromium", "User Data"], linux: "chromium" },
};

const LINUX_FLATPAK_IDS: Partial<Record<BrowserKey, string>> = {
  chrome: "com.google.Chrome",
  chromium: "org.chromium.Chromium",
  brave: "com.brave.Browser",
  edge: "com.microsoft.Edge",
};

const LINUX_SNAP_PARTS: Partial<Record<BrowserKey, string[]>> = {
  chromium: ["snap", "chromium", "common", "chromium"],
  brave: ["snap", "brave", "current", ".config", "BraveSoftware", "Brave-Browser"],
};

/**
 * The default user-data-dir for `browser`.
 *
 * On Linux the native, snap and Flatpak locations are tried and the first that exists
 * wins; when none exists the native path is returned anyway so the caller's error can
 * name a concrete path. macOS and Windows paths are not stat'ed.
 */
export function profileDataDir(
  browser: BrowserKey,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const parts = PROFILE_PARTS[browser];
  if (platform === "darwin") return path.join(home, "Library", "Application Support", ...parts.mac);
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return path.join(local, ...parts.win);
  }
  const config = env.XDG_CONFIG_HOME || path.join(home, ".config");
  const candidates = [path.join(config, ...parts.linux.split("/"))];
  const snap = LINUX_SNAP_PARTS[browser];
  if (snap) candidates.push(path.join(home, ...snap));
  const flatpak = LINUX_FLATPAK_IDS[browser];
  if (flatpak) candidates.push(path.join(home, ".var", "app", flatpak, "config", ...parts.linux.split("/")));
  for (const c of candidates) {
    try {
      if (statSync(c).isDirectory()) return c;
    } catch { /* next */ }
  }
  return candidates[0]!;
}

const DARWIN_APPS: Record<BrowserKey, string> = {
  chrome: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  chromium: "/Applications/Chromium.app/Contents/MacOS/Chromium",
  brave: "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  edge: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
};

const WINDOWS_APP_PARTS: Record<BrowserKey, string[][]> = {
  chrome: [["Google", "Chrome", "Application", "chrome.exe"]],
  chromium: [["Chromium", "Application", "chrome.exe"], ["Chromium", "Application", "chromium.exe"]],
  brave: [["BraveSoftware", "Brave-Browser", "Application", "brave.exe"]],
  edge: [["Microsoft", "Edge", "Application", "msedge.exe"]],
};

const LINUX_BINS: Record<BrowserKey, string[]> = {
  chrome: ["/opt/google/chrome/chrome", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable"],
  chromium: ["/usr/bin/chromium-browser", "/usr/bin/chromium", "/snap/bin/chromium"],
  brave: [
    "/usr/bin/brave-browser", "/usr/bin/brave-browser-stable", "/usr/bin/brave",
    "/snap/bin/brave", "/opt/brave.com/brave/brave-browser", "/opt/brave.com/brave/brave",
  ],
  edge: ["/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable", "/opt/microsoft/msedge/microsoft-edge"],
};

/**
 * Path to the user's OWN browser binary — not a bundled Chromium.
 *
 * This is load-bearing, not a convenience. Cookie values in the profile are encrypted
 * with a key the OS hands out per-application: macOS gates the "Chrome Safe Storage"
 * keychain item by the requesting app's code signature, Linux does the same through
 * gnome-keyring/kwallet, and Chrome 127+ on Windows binds the key to the installed
 * executable's own path (App-Bound Encryption). A different Chromium opening the same
 * profile therefore reads a jar it cannot decrypt and comes up signed out of everything.
 * Launching the user's real binary is what makes the copied session actually work.
 */
export function executablePath(
  browser: BrowserKey,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string | null {
  const present = (paths: string[]) => paths.find((p) => { try { return existsSync(p); } catch { return false; } }) ?? null;
  if (platform === "darwin") return present([DARWIN_APPS[browser]]);
  if (platform === "win32") {
    const bases = [
      env.PROGRAMFILES || "C:\\Program Files",
      env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)",
      env.LOCALAPPDATA || path.join(home, "AppData", "Local"),
    ];
    return present(bases.flatMap((b) => WINDOWS_APP_PARTS[browser].map((parts) => path.join(b, ...parts))));
  }
  return present(LINUX_BINS[browser]);
}

/** Human name for messages. */
export function browserLabel(browser: BrowserKey): string {
  return { chrome: "Chrome", edge: "Edge", brave: "Brave", chromium: "Chromium" }[browser];
}

export interface ResolvedBrowser {
  browser: BrowserKey;
  dataDir: string;
  executable: string;
}

/**
 * Resolve the browser to snapshot end to end, or explain why we won't.
 *
 * `override` skips detection for someone who runs two browsers and wants the non-default
 * one; it still has to be a supported Chromium with a real profile and binary on disk.
 */
export function resolveBrowser(
  override?: BrowserKey | null,
  platform: NodeJS.Platform = process.platform,
  run: Runner = defaultRunner,
): { ok: true; value: ResolvedBrowser } | { ok: false; error: string } {
  const detected = override ?? detectDefaultChromium(platform, run);
  if (detected === DETECTION_FAILED) {
    return {
      ok: false,
      error:
        "could not work out which browser is your default — the probe the OS answers that " +
        "question with failed. This is not a statement that your browser is unsupported. " +
        "Retry, or name one explicitly with `/passport browser <name>`.",
    };
  }
  if (detected === UNSUPPORTED_CHANNEL) {
    return {
      ok: false,
      error:
        "your default browser is a pre-release Chromium channel (Beta / Dev / Canary). Its profile " +
        "lives in a channel-specific directory this extension doesn't resolve, and guessing would " +
        "open a different account's profile. Set a stable Chrome / Edge / Brave / Chromium as your " +
        "default, or name one explicitly with `/passport browser <name>`.",
    };
  }
  if (!detected) {
    return {
      ok: false,
      error:
        "your default browser is not a supported Chromium browser (Chrome, Edge, Brave, Chromium). " +
        "Firefox and Safari store their sessions in formats this extension can't read. Name a " +
        "Chromium explicitly with `/passport browser <name>` if you have one installed.",
    };
  }
  const dataDir = profileDataDir(detected, platform);
  let dirOk = false;
  try { dirOk = statSync(dataDir).isDirectory(); } catch { dirOk = false; }
  if (!dirOk) {
    return { ok: false, error: `no ${browserLabel(detected)} profile found at ${dataDir}. Launch that browser at least once first.` };
  }
  const executable = executablePath(detected, platform);
  if (!executable) {
    return { ok: false, error: `${browserLabel(detected)} is your default browser but its executable isn't where it's expected to be. Reinstall it, or name another browser with \`/passport browser <name>\`.` };
  }
  return { ok: true, value: { browser: detected, dataDir, executable } };
}
