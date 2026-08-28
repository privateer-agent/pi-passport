// Where the grant lives.
//
// On disk rather than in memory, because a grant a person has to re-give every session is
// a grant they will eventually give carelessly. In their own config directory rather than
// ours, at 0600, because the file names the sites an agent may act as them on and that
// list is itself worth knowing.
//
// Note what is NOT stored here: nothing from the browser. No cookies, no tokens, no
// profile copy. The persisted state is a list of domain names and three booleans; every
// piece of session material is rebuilt from the live browser profile at launch and deleted
// at close.

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { BrowserKey } from "./detect.ts";
import { normalizeOrigin, validateGrant } from "./origins.ts";

export interface BrowseConfig {
  /** Registrable domains the agent may carry your session for. Empty = feature inert. */
  allow: string[];
  /** Ask before every page action. Default true; turning it off is a real decision. */
  confirmActions: boolean;
  /** Permit use with no interactive UI attached (harbor, routines, RPC). Default false. */
  allowUnattended: boolean;
  /** Copy saved passwords into the snapshot. Default false. */
  includePasswords: boolean;
  /** Copy autofill and payment data into the snapshot. Default false. */
  includeAutofill: boolean;
  /** Force a specific Chromium instead of the OS default. */
  browser: BrowserKey | null;
}

export const DEFAULT_CONFIG: BrowseConfig = {
  allow: [],
  confirmActions: true,
  allowUnattended: false,
  includePasswords: false,
  includeAutofill: false,
  browser: null,
};

export function configPath(home: string = homedir()): string {
  return path.join(home, ".pi", "passport.json");
}

/** Read the config, falling back to defaults for anything missing or malformed. */
export function readConfig(file: string = configPath()): BrowseConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { ...DEFAULT_CONFIG };
  }
  const o = (raw ?? {}) as Partial<Record<keyof BrowseConfig, unknown>>;
  // Validated on READ as well as on write: the file is hand-editable, and an entry typed
  // straight into it must clear the same bar as one added through /passport allow.
  const allow = Array.isArray(o.allow)
    ? [...new Set(o.allow.map((a) => { const v = validateGrant(String(a)); return v.ok ? v.host : null; })
        .filter((a): a is string => !!a))]
    : [];
  const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
  const browser = ["chrome", "edge", "brave", "chromium"].includes(String(o.browser))
    ? (o.browser as BrowserKey)
    : null;
  return {
    allow,
    confirmActions: bool(o.confirmActions, true),
    allowUnattended: bool(o.allowUnattended, false),
    includePasswords: bool(o.includePasswords, false),
    includeAutofill: bool(o.includeAutofill, false),
    browser,
  };
}

export function writeConfig(cfg: BrowseConfig, file: string = configPath()): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* Windows */ }
}

/** Add domains to the allow-list. Returns the added and the rejected. */
export function grant(cfg: BrowseConfig, inputs: string[]): { added: string[]; rejected: string[] } {
  const added: string[] = [];
  const rejected: string[] = [];
  for (const raw of inputs) {
    const v = validateGrant(raw);
    if (!v.ok) { rejected.push(`${raw} (${v.reason})`); continue; }
    if (!cfg.allow.includes(v.host)) { cfg.allow.push(v.host); added.push(v.host); }
  }
  cfg.allow.sort();
  return { added, rejected };
}

/** Remove domains from the allow-list. Returns those actually removed. */
export function revoke(cfg: BrowseConfig, inputs: string[]): string[] {
  const removed: string[] = [];
  for (const raw of inputs) {
    const host = normalizeOrigin(raw) ?? String(raw).trim().toLowerCase();
    const i = cfg.allow.indexOf(host);
    if (i >= 0) { cfg.allow.splice(i, 1); removed.push(host); }
  }
  return removed;
}
