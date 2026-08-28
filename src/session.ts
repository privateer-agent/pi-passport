// Launching the browser, and the two flags that decide whether any of this works.
//
// Playwright is the driver, but NOT the browser. `executablePath` points at the user's own
// Chrome/Edge/Brave binary, because the cookie jar we copied is encrypted with a key the
// operating system hands out per-application (see detect.ts). Playwright's bundled
// Chromium would launch fine and read every cookie as garbage.
//
// Then there are the defaults Playwright adds for us, two of which are fatal here:
//
//   --password-store=basic   tells Chromium to skip the OS keyring entirely
//   --use-mock-keychain      substitutes a fake macOS keychain
//
// Both exist so automation doesn't trip keychain prompts, and both are exactly right for
// a throwaway profile. Against a real one they mean the browser never asks for the key
// its cookies were sealed with, falls back to an empty store, and comes up signed out of
// everything — with no error anywhere, just a login page. They are removed here through
// `ignoreDefaultArgs`, which is the only reason a Playwright-driven real profile works at
// all. Anyone tempted to "clean up" that list should read this paragraph twice.
//
// Headless is refused for a related reason: Chromium's legacy headless mode keeps its own
// separate cookie store and loads none of the copied jar. A visible window is also the
// honest option — when an agent is acting as you, watching it do so is a feature.

import path from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { resolveBrowser, type BrowserKey } from "./detect.ts";
import { snapshotProfile, wipeSnapshot, SnapshotError, type SnapshotResult } from "./snapshot.ts";

/** Playwright defaults that would silently break real-profile cookie decryption. */
export const FATAL_DEFAULT_ARGS = ["--password-store=basic", "--use-mock-keychain"] as const;

export interface OpenSessionOptions {
  allow: readonly string[];
  browser?: BrowserKey | null;
  includePasswords?: boolean;
  includeAutofill?: boolean;
  /** Override the snapshot location. Defaults to a fresh 0700 directory under the OS temp dir. */
  snapshotDir?: string;
  timeoutMs?: number;
}

export interface BrowseSession {
  context: BrowserContext;
  page: Page;
  snapshot: SnapshotResult;
  allow: readonly string[];
  browser: BrowserKey;
  close(): Promise<void>;
}

let current: BrowseSession | null = null;

/** The live session, if one is open. */
export function currentSession(): BrowseSession | null {
  return current;
}

/**
 * Where the copy lives: a fresh private directory under the OS temp dir, not a stable
 * path in the user's home.
 *
 * Ephemeral by construction. The alternative — a managed directory that persists until
 * consent is revoked — means a copy of the user's live sessions sitting on disk between
 * runs, surviving reboots, waiting to be read by anything that can read their home
 * directory. The cost of rebuilding it each session is a few hundred milliseconds.
 */
function freshSnapshotDir(): string {
  return mkdtempSync(path.join(tmpdir(), "pi-passport-"));
}

/**
 * Open (or return) the browsing session.
 *
 * One session at a time, process-wide: two browsers on one copied profile would fight
 * over the same directory, and the second would either fail to lock it or silently open a
 * throwaway of its own — the failure mode being a session with no cookies that looks
 * exactly like a working one.
 */
export async function openSession(opts: OpenSessionOptions): Promise<BrowseSession> {
  if (current) return current;

  const resolved = resolveBrowser(opts.browser ?? null);
  if (!resolved.ok) throw new SnapshotError(resolved.error);
  const { browser, dataDir, executable } = resolved.value;

  const dir = opts.snapshotDir ?? freshSnapshotDir();
  const snapshot = await snapshotProfile({
    browser,
    sourceDir: dataDir,
    destDir: dir,
    allow: opts.allow,
    includePasswords: opts.includePasswords,
    includeAutofill: opts.includeAutofill,
  });

  // Imported here rather than at module load: pulling in Playwright costs real startup
  // time, and a terminal that never browses shouldn't pay it.
  const { chromium } = await import("playwright-core");

  let context: BrowserContext;
  try {
    context = await chromium.launchPersistentContext(dir, {
      executablePath: executable,
      headless: false,
      ignoreDefaultArgs: [...FATAL_DEFAULT_ARGS],
      args: [
        "--no-first-run",
        "--no-default-browser-check",
        // The copy must never write back to the user's account. Sync would push the
        // agent's browsing into their real history and settings on every device.
        "--disable-sync",
      ],
      viewport: null,
      timeout: opts.timeoutMs ?? 60_000,
    });
  } catch (e) {
    wipeSnapshot(dir);
    throw new SnapshotError(`could not start ${executable}: ${(e as Error).message}`);
  }

  // esbuild (which tsx runs this package through) rewrites named functions into
  // `__name(fn, "fn")` calls for stack-trace fidelity. That helper exists in the Node
  // module scope, NOT in the page — so any evaluated function containing a named inner
  // function dies with "__name is not defined" the first time it runs in the browser.
  // Defining a no-op in the page, before any of our code reaches it, is the smallest fix
  // that does not require giving up typed browser-side source. Passed as a string so the
  // transform cannot touch this line either, and as an init script so it survives every
  // navigation rather than only the first.
  await context.addInitScript({ content: "globalThis.__name = globalThis.__name || function (f) { return f; };" });

  const page = context.pages()[0] ?? (await context.newPage());
  // The init script only runs for documents loaded after it is registered; the tab that
  // came up with the browser is already loaded, so seed that one directly.
  await page.evaluate("globalThis.__name = globalThis.__name || function (f) { return f; };").catch(() => {});

  const session: BrowseSession = {
    context,
    page,
    snapshot,
    allow: [...opts.allow],
    browser,
    async close() {
      current = null;
      try { await context.close(); } catch { /* already gone */ }
      // The copy outlives the browser by design — Chromium writes on shutdown — so the
      // wipe happens after the close resolves, and unconditionally.
      wipeSnapshot(dir);
    },
  };
  current = session;
  return session;
}

/** Close and wipe whatever is open. Safe to call when nothing is. */
export async function closeSession(): Promise<void> {
  const s = current;
  if (!s) return;
  await s.close();
}

/** Close on process exit so a crashed or Ctrl-C'd terminal doesn't leave a jar on disk. */
let exitHooked = false;
export function hookProcessExit(): void {
  if (exitHooked) return;
  exitHooked = true;
  const cleanup = () => {
    const s = current;
    if (!s) return;
    current = null;
    // Synchronous best effort — an exit handler cannot await. The directory is what
    // matters; an orphaned browser process is visible and closable, a cookie copy is not.
    try { void s.context.close(); } catch { /* ignore */ }
    wipeSnapshot(s.snapshot.dir);
  };
  process.once("exit", cleanup);
  process.once("SIGINT", () => { cleanup(); process.exit(130); });
  process.once("SIGTERM", () => { cleanup(); process.exit(143); });
}

export type { Browser, BrowserContext, Page };
