// Build the profile the agent actually browses in: a copy of yours, cut down to the
// sites you granted, thrown away when the session ends.
//
// WHY A COPY AT ALL. Two hard reasons, either one sufficient. Chromium 136 and later
// silently refuse to open a remote-debugging port when the user-data-dir is the default
// one — the browser starts, nothing listens, no error. And your running browser holds
// that directory's SingletonLock, so a second process opening it either fights for the
// lock or hijacks your live window. A separate directory sidesteps both, and has the
// property that matters more than either: the agent's browsing writes land somewhere we
// can delete, not in your real profile.
//
// WHAT GOES IN. As little as will still log you in. `Local State` (on Windows it carries
// the DPAPI-wrapped key the cookie jar is encrypted with, so the copy is undecryptable
// without it), the active profile's `Preferences`, and the cookie database — filtered.
// Not `Login Data`, which is your saved passwords: a session cookie is what browsing as
// you requires, and a password database is a strictly larger grant that nothing here
// needs. Not `Web Data` (autofill, card numbers) for the same reason. Not history, not
// Local Storage, not IndexedDB, not extensions — beyond being unnecessary they are also
// what makes a profile hundreds of megabytes and what wedges a freshly-launched renderer
// while service workers replay.
//
// WHICH profile. Chromium opens `Default` inside a user-data-dir unless told otherwise,
// but a person's real signed-in session usually lives in whichever profile they actually
// use — `Profile 3`, say. `Local State → profile.last_used` names it, and its auth is
// mirrored into the copy's `Default` so the launched browser lands on the right account.
// Reading `Default` blindly is the difference between a working session and a mystifying
// "why am I logged out of everything".

import { DatabaseSync, backup } from "node:sqlite";
import { chmodSync, copyFileSync, existsSync, mkdirSync, openSync, closeSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { browserLabel, type BrowserKey } from "./detect.ts";
import { cookieKeepClause, normalizeOrigin } from "./origins.ts";

export interface SnapshotOptions {
  browser: BrowserKey;
  /** The real user-data-dir to copy FROM. */
  sourceDir: string;
  /** Where the copy goes. Created 0700; caller owns wiping it. */
  destDir: string;
  /** Registrable domains whose cookies survive the filter. Everything else is deleted. */
  allow: readonly string[];
  /** Copy saved passwords too. Off by default and deliberately awkward to turn on. */
  includePasswords?: boolean;
  /** Copy autofill/payment data too. Off by default. */
  includeAutofill?: boolean;
}

export interface SnapshotResult {
  dir: string;
  /** The source profile directory name the auth came from, e.g. "Default" or "Profile 3". */
  sourceProfile: string;
  /** Cookies present before filtering, and after. */
  cookiesBefore: number;
  cookiesKept: number;
  /** Granted domains that ended up with no cookies at all — i.e. you aren't signed in there. */
  emptyGrants: string[];
}

export class SnapshotError extends Error {
  readonly locked: boolean;
  constructor(message: string, locked = false) {
    super(message);
    this.name = "SnapshotError";
    this.locked = locked;
  }
}

/**
 * The profile directory Chromium last used, from `Local State → profile.last_used`.
 * Falls back to `Default` when Local State is missing, unparseable, or names a directory
 * that isn't there.
 */
export function lastUsedProfile(sourceDir: string): string {
  try {
    const raw = readFileSync(path.join(sourceDir, "Local State"), "utf8");
    const state = JSON.parse(raw) as { profile?: { last_used?: unknown } };
    const last = state?.profile?.last_used;
    if (typeof last === "string" && last && statSync(path.join(sourceDir, last)).isDirectory()) return last;
  } catch { /* fall through */ }
  return "Default";
}

/**
 * The active profile's cookie database, as a path RELATIVE to the profile directory.
 *
 * Chromium moved this from `Cookies` to `Network/Cookies` and both layouts are still in
 * the wild — the same Chrome version can be on either depending on how old the profile is.
 * The relative path is returned rather than just the absolute one because the copy has to
 * be written to the SAME place: a jar written to `Network/Cookies` for a browser that
 * reads `Cookies` is not read at all, and the resulting session is silently signed out of
 * everything while looking perfectly healthy. (Observed live — this is not hypothetical.)
 */
export function cookieDbRelPath(sourceDir: string, profile: string): string | null {
  for (const rel of [path.join("Network", "Cookies"), "Cookies"]) {
    if (existsSync(path.join(sourceDir, profile, rel))) return rel;
  }
  return null;
}

/** Absolute path to the active profile's cookie database. */
export function cookieDbPath(sourceDir: string, profile: string): string | null {
  const rel = cookieDbRelPath(sourceDir, profile);
  return rel ? path.join(sourceDir, profile, rel) : null;
}

/**
 * Is the profile held open by a running browser?
 *
 * Windows only, in practice. A running Chrome/Edge/Brave opens its cookie database with a
 * deny-all share mode, so even a read fails with EPERM/EBUSY — and a blocking file
 * operation against it can hang for minutes. This is a single cheap open attempt used to
 * refuse BEFORE any copying starts. POSIX has no mandatory locking, so this returns false
 * there and copy-while-running works fine.
 */
export function profileIsLocked(sourceDir: string, profile: string): boolean {
  const db = cookieDbPath(sourceDir, profile);
  if (!db) return false;
  try {
    closeSync(openSync(db, "r"));
    return false;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "EPERM" || code === "EACCES" || code === "EBUSY";
  }
}

/**
 * Copy one SQLite database out from under a live writer.
 *
 * `node:sqlite`'s online backup reads a consistent committed snapshot while the source is
 * open elsewhere, which a plain file copy cannot do — a byte copy of a database mid-write
 * yields a torn file, and its `-wal` sidecar (which we deliberately never copy) holds
 * commits the main file doesn't have yet. The backup folds those in.
 */
async function backupDb(src: string, dest: string): Promise<void> {
  mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  const source = new DatabaseSync(src, { readOnly: true });
  try {
    await backup(source, dest);
  } finally {
    source.close();
  }
}

/**
 * Delete every cookie outside the allow-list, then VACUUM.
 *
 * The VACUUM is not housekeeping. A plain DELETE leaves the old rows sitting in the
 * database file's free pages, so the cookies you didn't grant would still be sitting in a
 * file on disk in readable form — encrypted values, but present, and recoverable. VACUUM
 * rewrites the file without them, which is what makes "only these origins" true of the
 * artifact and not merely of the queries run against it.
 */
function filterCookies(dbPath: string, allow: readonly string[]): { before: number; kept: number; hosts: string[] } {
  const db = new DatabaseSync(dbPath);
  try {
    const before = (db.prepare("SELECT COUNT(*) AS n FROM cookies").get() as { n: number }).n;
    const { sql, params } = cookieKeepClause(allow);
    db.prepare(`DELETE FROM cookies WHERE NOT (${sql})`).run(...params);
    const kept = (db.prepare("SELECT COUNT(*) AS n FROM cookies").get() as { n: number }).n;
    const hosts = (db.prepare("SELECT DISTINCT host_key AS h FROM cookies").all() as { h: string }[]).map((r) => r.h);
    db.exec("VACUUM");
    return { before, kept, hosts };
  } finally {
    db.close();
  }
}

/**
 * Produce the browsing profile.
 *
 * Throws `SnapshotError` rather than returning a half-built directory: a copy that is
 * missing its cookies looks identical to a working one until the agent reports being
 * logged out of a site the user just granted, and by then the run has wasted a turn
 * arguing with a login page.
 */
export async function snapshotProfile(opts: SnapshotOptions): Promise<SnapshotResult> {
  const { browser, sourceDir, destDir } = opts;
  const allow = [...new Set(opts.allow.map((a) => normalizeOrigin(a)).filter((a): a is string => !!a))];
  if (allow.length === 0) {
    throw new SnapshotError(
      "no origins are granted yet, so there is nothing to browse as you. Grant one with " +
      "`/passport allow <domain>` (for example `/passport allow github.com`) first.",
    );
  }
  if (!existsSync(sourceDir)) {
    throw new SnapshotError(`no ${browserLabel(browser)} profile at ${sourceDir}. Launch that browser at least once first.`);
  }

  const sourceProfile = lastUsedProfile(sourceDir);
  if (profileIsLocked(sourceDir, sourceProfile)) {
    throw new SnapshotError(
      `${browserLabel(browser)} is running and is holding its profile locked, so its cookies can't ` +
      "be copied. Fully quit it — including any background or tray instance — and retry.",
      true,
    );
  }

  // Fresh every time. A snapshot left over from a previous run would carry cookies for
  // origins that may since have been revoked, and reusing it would make revocation a lie.
  rmSync(destDir, { recursive: true, force: true });
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  try { chmodSync(destDir, 0o700); } catch { /* best effort; Windows has no mode bits */ }
  const destProfile = path.join(destDir, "Default");
  mkdirSync(destProfile, { recursive: true, mode: 0o700 });

  // Local State: startup file, and on Windows the wrapped cookie-encryption key.
  const localState = path.join(sourceDir, "Local State");
  if (existsSync(localState)) {
    try { copyFileSync(localState, path.join(destDir, "Local State")); } catch { /* non-fatal */ }
  }
  // Preferences: without it Chromium first-runs into a setup state that the agent then
  // has to click through before it can see a page.
  const prefs = path.join(sourceDir, sourceProfile, "Preferences");
  if (existsSync(prefs)) {
    try { copyFileSync(prefs, path.join(destProfile, "Preferences")); } catch { /* non-fatal */ }
  }

  const cookieRel = cookieDbRelPath(sourceDir, sourceProfile);
  const srcCookies = cookieRel ? path.join(sourceDir, sourceProfile, cookieRel) : null;
  if (!srcCookies || !cookieRel) {
    throw new SnapshotError(
      `the ${browserLabel(browser)} profile at ${sourceDir} has no cookie database, so there is no ` +
      "session to browse with. Sign in to a site in that browser first.",
    );
  }
  // Mirror the source layout exactly — see cookieDbRelPath. Guessing the location is how
  // you get a browser that launches fine and is signed in to nothing.
  const destCookies = path.join(destProfile, cookieRel);
  try {
    await backupDb(srcCookies, destCookies);
  } catch (e) {
    throw new SnapshotError(
      `could not read the ${browserLabel(browser)} cookie database (${(e as Error).message}). ` +
      "Close that browser and retry.",
    );
  }

  let stats: { before: number; kept: number; hosts: string[] };
  try {
    stats = filterCookies(destCookies, allow);
  } catch (e) {
    // A jar we cannot filter is a jar we must not hand over — failing to narrow it means
    // launching with the user's whole identity, which is exactly what this refuses to do.
    rmSync(destDir, { recursive: true, force: true });
    throw new SnapshotError(`could not apply the origin allow-list to the copied cookies (${(e as Error).message}); nothing was launched.`);
  }

  if (opts.includePasswords) {
    for (const rel of ["Login Data", "Login Data For Account"]) {
      const s = path.join(sourceDir, sourceProfile, rel);
      if (existsSync(s)) {
        try { await backupDb(s, path.join(destProfile, rel)); } catch { /* non-fatal */ }
      }
    }
  }
  if (opts.includeAutofill) {
    const s = path.join(sourceDir, sourceProfile, "Web Data");
    if (existsSync(s)) {
      try { await backupDb(s, path.join(destProfile, "Web Data")); } catch { /* non-fatal */ }
    }
  }

  const emptyGrants = allow.filter((a) => !stats.hosts.some((h) => {
    const host = h.replace(/^\.+/, "");
    return host === a || host.endsWith(`.${a}`);
  }));

  return {
    dir: destDir,
    sourceProfile,
    cookiesBefore: stats.before,
    cookiesKept: stats.kept,
    emptyGrants,
  };
}

/** Remove a snapshot. Best-effort and idempotent — called on close, and on consent change. */
export function wipeSnapshot(dir: string): void {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}
