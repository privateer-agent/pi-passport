import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cookieDbPath, lastUsedProfile, snapshotProfile, SnapshotError, wipeSnapshot } from "../src/snapshot.ts";

/** Build a throwaway Chromium user-data-dir with a cookie jar in it. */
function makeProfile(opts: { lastUsed?: string; hosts?: string[] } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "pib-src-"));
  const profile = opts.lastUsed ?? "Default";
  mkdirSync(path.join(root, profile, "Network"), { recursive: true });
  writeFileSync(
    path.join(root, "Local State"),
    JSON.stringify({ profile: { last_used: profile } }),
  );
  writeFileSync(path.join(root, profile, "Preferences"), JSON.stringify({ some: "pref" }));
  const db = new DatabaseSync(path.join(root, profile, "Network", "Cookies"));
  db.exec("CREATE TABLE cookies (host_key TEXT, name TEXT, encrypted_value BLOB)");
  const hosts = opts.hosts ?? [".google.com", "mail.google.com", "github.com", "bank.example", "evilgoogle.com"];
  const ins = db.prepare("INSERT INTO cookies VALUES (?, ?, ?)");
  for (const h of hosts) ins.run(h, "SID", `secret-for-${h}`);
  db.close();
  return { root, profile };
}

test("lastUsedProfile reads Local State, and falls back when it lies", () => {
  const { root } = makeProfile({ lastUsed: "Profile 3" });
  assert.equal(lastUsedProfile(root), "Profile 3");

  // Names a directory that isn't there → Default, not a crash.
  writeFileSync(path.join(root, "Local State"), JSON.stringify({ profile: { last_used: "Profile 9" } }));
  assert.equal(lastUsedProfile(root), "Default");

  writeFileSync(path.join(root, "Local State"), "not json at all");
  assert.equal(lastUsedProfile(root), "Default");
  rmSync(root, { recursive: true, force: true });
});

test("cookieDbPath prefers the modern Network/Cookies location", () => {
  const { root, profile } = makeProfile();
  assert.equal(cookieDbPath(root, profile), path.join(root, profile, "Network", "Cookies"));
  assert.equal(cookieDbPath(root, "Nonexistent"), null);
  rmSync(root, { recursive: true, force: true });
});

test("the snapshot keeps only granted cookies and leaves no trace of the rest", async () => {
  const { root } = makeProfile();
  const dest = path.join(mkdtempSync(path.join(tmpdir(), "pib-dst-")), "profile");

  const res = await snapshotProfile({
    browser: "chrome",
    sourceDir: root,
    destDir: dest,
    allow: ["google.com"],
  });

  assert.equal(res.cookiesBefore, 5);
  assert.equal(res.cookiesKept, 2, "google.com and mail.google.com only");

  const copied = path.join(dest, "Default", "Network", "Cookies");
  const db = new DatabaseSync(copied);
  const hosts = (db.prepare("SELECT host_key AS h FROM cookies").all() as { h: string }[]).map((r) => r.h).sort();
  db.close();
  assert.deepEqual(hosts, [".google.com", "mail.google.com"]);

  // The point of the VACUUM: the revoked cookies must be gone from the FILE, not merely
  // absent from query results. A DELETE alone leaves them readable in free pages.
  const bytes = readFileSync(copied);
  assert.equal(bytes.includes(Buffer.from("secret-for-github.com")), false, "revoked cookie value still present in the file");
  assert.equal(bytes.includes(Buffer.from("secret-for-bank.example")), false, "revoked cookie value still present in the file");
  assert.equal(bytes.includes(Buffer.from("secret-for-.google.com")), true, "granted cookie should survive");

  // Local State and Preferences come across; passwords and autofill do not.
  assert.ok(existsSync(path.join(dest, "Local State")));
  assert.ok(existsSync(path.join(dest, "Default", "Preferences")));
  assert.equal(existsSync(path.join(dest, "Default", "Login Data")), false);
  assert.equal(existsSync(path.join(dest, "Default", "Web Data")), false);

  rmSync(root, { recursive: true, force: true });
  wipeSnapshot(dest);
});

test("a lookalike domain is not covered by a grant", async () => {
  const { root } = makeProfile({ hosts: ["github.com", "github.com.evil.com", "notgithub.com"] });
  const dest = path.join(mkdtempSync(path.join(tmpdir(), "pib-dst-")), "profile");
  const res = await snapshotProfile({ browser: "chrome", sourceDir: root, destDir: dest, allow: ["github.com"] });
  assert.equal(res.cookiesKept, 1);
  rmSync(root, { recursive: true, force: true });
  wipeSnapshot(dest);
});

test("an empty allow-list refuses rather than copying everything", async () => {
  const { root } = makeProfile();
  const dest = path.join(mkdtempSync(path.join(tmpdir(), "pib-dst-")), "profile");
  await assert.rejects(
    () => snapshotProfile({ browser: "chrome", sourceDir: root, destDir: dest, allow: [] }),
    (e: unknown) => e instanceof SnapshotError && /no origins are granted/.test((e as Error).message),
  );
  assert.equal(existsSync(dest), false, "nothing should have been written");
  rmSync(root, { recursive: true, force: true });
});

test("granting a site you are not signed into is reported, not silently ignored", async () => {
  const { root } = makeProfile({ hosts: ["github.com"] });
  const dest = path.join(mkdtempSync(path.join(tmpdir(), "pib-dst-")), "profile");
  const res = await snapshotProfile({
    browser: "chrome", sourceDir: root, destDir: dest, allow: ["github.com", "gitlab.com"],
  });
  assert.deepEqual(res.emptyGrants, ["gitlab.com"]);
  rmSync(root, { recursive: true, force: true });
  wipeSnapshot(dest);
});

test("the auth comes from the profile actually in use, not from Default", async () => {
  // The bug this guards: a person whose real session lives in "Profile 3" gets a snapshot
  // built from an empty "Default" and an agent that is signed out of everything.
  const { root } = makeProfile({ lastUsed: "Profile 3", hosts: ["github.com"] });
  mkdirSync(path.join(root, "Default", "Network"), { recursive: true });
  const decoy = new DatabaseSync(path.join(root, "Default", "Network", "Cookies"));
  decoy.exec("CREATE TABLE cookies (host_key TEXT, name TEXT, encrypted_value BLOB)");
  decoy.close();

  const dest = path.join(mkdtempSync(path.join(tmpdir(), "pib-dst-")), "profile");
  const res = await snapshotProfile({ browser: "chrome", sourceDir: root, destDir: dest, allow: ["github.com"] });
  assert.equal(res.sourceProfile, "Profile 3");
  assert.equal(res.cookiesKept, 1, "should have taken Profile 3's jar, not Default's empty one");
  rmSync(root, { recursive: true, force: true });
  wipeSnapshot(dest);
});

test("passwords and autofill come across only when explicitly asked for", async () => {
  const { root, profile } = makeProfile({ hosts: ["github.com"] });
  for (const name of ["Login Data", "Web Data"]) {
    const db = new DatabaseSync(path.join(root, profile, name));
    db.exec("CREATE TABLE t (a TEXT)");
    db.close();
  }
  const dest = path.join(mkdtempSync(path.join(tmpdir(), "pib-dst-")), "profile");
  await snapshotProfile({
    browser: "chrome", sourceDir: root, destDir: dest, allow: ["github.com"],
    includePasswords: true, includeAutofill: true,
  });
  assert.ok(existsSync(path.join(dest, "Default", "Login Data")));
  assert.ok(existsSync(path.join(dest, "Default", "Web Data")));
  rmSync(root, { recursive: true, force: true });
  wipeSnapshot(dest);
});

test("a re-snapshot does not inherit the previous run's cookies", async () => {
  const { root } = makeProfile();
  const dest = path.join(mkdtempSync(path.join(tmpdir(), "pib-dst-")), "profile");
  await snapshotProfile({ browser: "chrome", sourceDir: root, destDir: dest, allow: ["google.com", "github.com"] });
  // Grant narrowed: the rebuild must not leave github.com behind from the wider run.
  const res = await snapshotProfile({ browser: "chrome", sourceDir: root, destDir: dest, allow: ["github.com"] });
  assert.equal(res.cookiesKept, 1);
  const bytes = readFileSync(path.join(dest, "Default", "Network", "Cookies"));
  assert.equal(bytes.includes(Buffer.from("secret-for-.google.com")), false);
  rmSync(root, { recursive: true, force: true });
  wipeSnapshot(dest);
});

test("a missing profile is a clear refusal", async () => {
  await assert.rejects(
    () => snapshotProfile({
      browser: "chrome",
      sourceDir: path.join(tmpdir(), "definitely-not-a-profile-dir-xyz"),
      destDir: path.join(tmpdir(), "pib-unused"),
      allow: ["github.com"],
    }),
    (e: unknown) => e instanceof SnapshotError && /Launch that browser at least once/.test((e as Error).message),
  );
});

test("the Playwright args that break cookie decryption stay on the removal list", async () => {
  // Guard, not a behaviour test. Measured live: leaving these in yields 0 readable cookies
  // from a jar that otherwise gives 14 — a silently signed-out session with no error
  // anywhere. Anyone tidying up session.ts should have to delete this test on purpose.
  const { FATAL_DEFAULT_ARGS } = await import("../src/session.ts");
  assert.deepEqual([...FATAL_DEFAULT_ARGS].sort(), ["--password-store=basic", "--use-mock-keychain"]);
});

test("the copy mirrors whichever cookie layout the source profile uses", async () => {
  // Chrome on this machine keeps cookies at Default/Cookies, not Default/Network/Cookies.
  // Writing the copy to the wrong one produces a browser that launches fine and is signed
  // in to nothing — observed live before this was fixed.
  for (const rel of [["Cookies"], ["Network", "Cookies"]]) {
    const root = mkdtempSync(path.join(tmpdir(), "pib-layout-"));
    mkdirSync(path.join(root, "Default", ...rel.slice(0, -1)), { recursive: true });
    writeFileSync(path.join(root, "Local State"), JSON.stringify({ profile: { last_used: "Default" } }));
    const db = new DatabaseSync(path.join(root, "Default", ...rel));
    db.exec("CREATE TABLE cookies (host_key TEXT, name TEXT, encrypted_value BLOB)");
    db.prepare("INSERT INTO cookies VALUES (?,?,?)").run("github.com", "s", "v");
    db.close();

    const dest = path.join(mkdtempSync(path.join(tmpdir(), "pib-dst-")), "profile");
    await snapshotProfile({ browser: "chrome", sourceDir: root, destDir: dest, allow: ["github.com"] });
    assert.ok(existsSync(path.join(dest, "Default", ...rel)), `copy should live at Default/${rel.join("/")}`);
    rmSync(root, { recursive: true, force: true });
    wipeSnapshot(dest);
  }
});
