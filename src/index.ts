// Package root. The extension entry is the default export; the pieces are exported
// individually so a host that wants the profile machinery without the tools (to hand the
// snapshot to its own driver, say) can take just that.

export { default, default as makePiPassportExtension, type PiPassportOptions } from "./extension.ts";
export {
  detectDefaultChromium, resolveBrowser, profileDataDir, executablePath, browserLabel,
  parseLaunchServicesHttps, UNSUPPORTED_CHANNEL, DETECTION_FAILED, CHROMIUM_BROWSERS,
  type BrowserKey, type DetectResult, type ResolvedBrowser,
} from "./detect.ts";
export {
  normalizeOrigin, validateGrant, hostMatchesAllow, grantsForUrl, isGranted, cookieKeepClause,
} from "./origins.ts";
export {
  snapshotProfile, wipeSnapshot, lastUsedProfile, cookieDbPath, cookieDbRelPath, profileIsLocked,
  SnapshotError, type SnapshotOptions, type SnapshotResult,
} from "./snapshot.ts";
export {
  openSession, closeSession, currentSession, hookProcessExit, FATAL_DEFAULT_ARGS,
  type BrowseSession, type OpenSessionOptions,
} from "./session.ts";
export {
  snapshotPage, renderSnapshot, act, locatorForRef, REF_ATTR, MAX_TEXT_CHARS, MAX_ELEMENTS,
  type PageSnapshot, type PageElement, type ActAction,
} from "./page.ts";
export { makeBrowseTools, BROWSE_TOOL_NAMES, BROWSE_ACTING_TOOLS, type ConfigReader } from "./tools.ts";
export {
  readConfig, writeConfig, configPath, grant, revoke, DEFAULT_CONFIG, type BrowseConfig,
} from "./config.ts";
