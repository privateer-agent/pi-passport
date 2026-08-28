import { test } from "node:test";
import assert from "node:assert/strict";
import {
  detectDefaultChromium, executablePath, parseLaunchServicesHttps, profileDataDir,
  resolveBrowser, UNSUPPORTED_CHANNEL, DETECTION_FAILED,
} from "../src/detect.ts";

const LS_DUMP = `(
    {
        LSHandlerContentType = "public.png";
        LSHandlerRoleAll = "com.apple.preview";
    },
    {
        LSHandlerPreferredVersions =         {
            LSHandlerRoleAll = "7559.97";
        };
        LSHandlerRoleAll = "com.google.chrome";
        LSHandlerURLScheme = https;
    }
)`;

test("the LaunchServices parse finds the https handler, not a version number", () => {
  // The nested LSHandlerPreferredVersions block carries a version on macOS 26. Matched
  // first it returns "7559.97" and detection fails on a machine whose default IS Chrome.
  assert.equal(parseLaunchServicesHttps(LS_DUMP), "com.google.chrome");
});

test("the LaunchServices parse ignores handlers for other schemes", () => {
  const dump = `({ LSHandlerRoleAll = "org.mozilla.firefox"; LSHandlerURLScheme = ftp; })`;
  assert.equal(parseLaunchServicesHttps(dump), null);
});

test("macOS: a Chrome default resolves, a Firefox default does not", () => {
  assert.equal(detectDefaultChromium("darwin", () => LS_DUMP), "chrome");
  const firefox = `({ LSHandlerRoleAll = "org.mozilla.firefox"; LSHandlerURLScheme = https; })`;
  assert.equal(detectDefaultChromium("darwin", () => firefox), null);
});

test("macOS: a Canary default fails closed instead of driving stable Chrome", () => {
  const canary = `({ LSHandlerRoleAll = "com.google.chrome.canary"; LSHandlerURLScheme = https; })`;
  assert.equal(detectDefaultChromium("darwin", () => canary), UNSUPPORTED_CHANNEL);
});

test("Windows: ProgId maps to a browser, and channels fail closed", () => {
  const reg = (progId: string) => () =>
    `\r\nHKEY_CURRENT_USER\\...\\UserChoice\r\n    ProgId    REG_SZ    ${progId}\r\n`;
  assert.equal(detectDefaultChromium("win32", reg("ChromeHTML")), "chrome");
  assert.equal(detectDefaultChromium("win32", reg("ChromeHTML.X7QW")), "chrome");
  assert.equal(detectDefaultChromium("win32", reg("MSEdgeHTM")), "edge");
  assert.equal(detectDefaultChromium("win32", reg("BraveHTML")), "brave");
  // ChromeBHTML (Beta) shares the ChromeHTML prefix — a loose match drives the wrong profile.
  assert.equal(detectDefaultChromium("win32", reg("ChromeBHTML")), UNSUPPORTED_CHANNEL);
  assert.equal(detectDefaultChromium("win32", reg("FirefoxURL-308046")), null);
});

test("Linux: .desktop names map, and channel names fail closed", () => {
  const xdg = (name: string) => () => `${name}\n`;
  assert.equal(detectDefaultChromium("linux", xdg("google-chrome.desktop")), "chrome");
  assert.equal(detectDefaultChromium("linux", xdg("com.google.Chrome.desktop")), "chrome");
  assert.equal(detectDefaultChromium("linux", xdg("brave-browser.desktop")), "brave");
  // Contains "google-chrome" as a substring — must not resolve to stable.
  assert.equal(detectDefaultChromium("linux", xdg("google-chrome-beta.desktop")), UNSUPPORTED_CHANNEL);
  assert.equal(detectDefaultChromium("linux", xdg("firefox.desktop")), null);
});

test("a failed probe is reported as a failed probe, not as 'not Chromium'", () => {
  // Measured: the first LaunchServices read in a process can take ~5.4s, so a probe CAN
  // time out on a machine whose default is Chrome. Collapsing that into null would tell
  // that user their browser is unsupported, which is both false and unactionable.
  const throwing = () => { throw new Error("spawnSync defaults ETIMEDOUT"); };
  assert.equal(detectDefaultChromium("darwin", throwing), DETECTION_FAILED);
  assert.equal(detectDefaultChromium("win32", throwing), DETECTION_FAILED);
  assert.equal(detectDefaultChromium("linux", throwing), DETECTION_FAILED);

  const r = resolveBrowser(null, "darwin", throwing);
  assert.equal(r.ok, false);
  assert.match((r as { error: string }).error, /could not work out which browser/);
  assert.doesNotMatch((r as { error: string }).error, /not a supported Chromium/);
});

test("profile paths follow each platform's convention", () => {
  const env = { LOCALAPPDATA: "C:\\Users\\x\\AppData\\Local", XDG_CONFIG_HOME: "/home/x/.config" };
  assert.match(profileDataDir("chrome", "darwin", env, "/Users/x"), /Library\/Application Support\/Google\/Chrome$/);
  assert.match(profileDataDir("edge", "win32", env, "C:\\Users\\x"), /Microsoft[\\/]Edge[\\/]User Data$/);
  assert.match(profileDataDir("brave", "linux", env, "/home/x"), /BraveSoftware\/Brave-Browser$/);
});

test("an unfindable binary is reported rather than substituted", () => {
  // No Chromium is installed at these Windows paths on this machine, so the lookup misses —
  // and must return null rather than falling back to some other browser.
  assert.equal(executablePath("chrome", "win32", { PROGRAMFILES: "/nonexistent" }, "/nonexistent"), null);
});

test("resolveBrowser explains a non-Chromium default in words a person can act on", () => {
  const r = resolveBrowser(null, "darwin", () => `({ LSHandlerRoleAll = "org.mozilla.firefox"; LSHandlerURLScheme = https; })`);
  assert.equal(r.ok, false);
  assert.match((r as { error: string }).error, /not a supported Chromium browser/);
  assert.match((r as { error: string }).error, /Firefox and Safari/);
});

test("resolveBrowser names the channel problem specifically", () => {
  const r = resolveBrowser(null, "darwin", () => `({ LSHandlerRoleAll = "com.google.chrome.beta"; LSHandlerURLScheme = https; })`);
  assert.equal(r.ok, false);
  assert.match((r as { error: string }).error, /pre-release Chromium channel/);
});
