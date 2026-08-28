import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import makePiPassportExtension from "../src/extension.ts";
import { grant, readConfig, revoke, writeConfig, DEFAULT_CONFIG } from "../src/config.ts";

function tmpConfig(cfg: Partial<typeof DEFAULT_CONFIG> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "pib-cfg-"));
  const file = path.join(dir, "browse.json");
  writeConfig({ ...DEFAULT_CONFIG, ...cfg }, file);
  return { dir, file };
}

/** Minimal stand-in for Pi's ExtensionAPI: captures registrations and hooks. */
function fakePi() {
  const tools: any[] = [];
  const commands: Record<string, any> = {};
  const hooks: Record<string, Function[]> = {};
  return {
    tools, commands, hooks,
    registerTool: (def: any) => tools.push(def),
    registerCommand: (name: string, spec: any) => { commands[name] = spec; },
    on: (name: string, fn: Function) => { (hooks[name] ??= []).push(fn); },
    async toolCall(toolName: string, input: any, ctx: any) {
      for (const fn of hooks.tool_call ?? []) {
        const r = await fn({ toolName, input }, ctx);
        if (r) return r;
      }
      return undefined;
    },
  };
}

const attendedCtx = (answers: string[] = []) => ({
  hasUI: true,
  mode: "tui",
  ui: {
    select: async () => answers.shift() ?? "Deny",
    notify: () => {},
  },
});

test("config round-trips, normalizes and is written owner-only", () => {
  const { dir, file } = tmpConfig();
  const cfg = readConfig(file);
  grant(cfg, ["HTTPS://GitHub.com/some/path", "not a host", "github.com"]);
  writeConfig(cfg, file);

  const read = readConfig(file);
  assert.deepEqual(read.allow, ["github.com"], "normalized, deduped, junk dropped");
  if (process.platform !== "win32") {
    assert.equal(statSync(file).mode & 0o777, 0o600);
  }
  assert.deepEqual(revoke(read, ["github.com"]), ["github.com"]);
  rmSync(dir, { recursive: true, force: true });
});

test("a malformed config file falls back to safe defaults rather than throwing", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pib-cfg-"));
  const file = path.join(dir, "browse.json");
  writeFileSync(file, "{ not json");
  const cfg = readConfig(file);
  assert.deepEqual(cfg.allow, []);
  assert.equal(cfg.confirmActions, true, "defaults must be the strict ones");
  assert.equal(cfg.allowUnattended, false);
  assert.equal(cfg.includePasswords, false);
  rmSync(dir, { recursive: true, force: true });
});

test("the extension registers its four tools and the /browse command", () => {
  const { dir, file } = tmpConfig();
  const pi = fakePi();
  makePiPassportExtension({ configFile: file })(pi as any);
  assert.deepEqual(pi.tools.map((t) => t.name).sort(), ["browse_act", "browse_close", "browse_open", "browse_snapshot"]);
  assert.ok(pi.commands.passport, "/passport should be registered");
  rmSync(dir, { recursive: true, force: true });
});

test("with nothing granted, every browse tool is blocked with instructions", async () => {
  const { dir, file } = tmpConfig({ allow: [] });
  const pi = fakePi();
  makePiPassportExtension({ configFile: file })(pi as any);
  for (const tool of ["browse_open", "browse_snapshot", "browse_act", "browse_close"]) {
    const r = await pi.toolCall(tool, { url: "https://github.com" }, attendedCtx());
    assert.equal(r?.block, true, `${tool} should be blocked`);
    assert.match(r.reason, /no sites have been granted/);
  }
  rmSync(dir, { recursive: true, force: true });
});

test("an unattended run is refused even with grants in place", async () => {
  const { dir, file } = tmpConfig({ allow: ["github.com"] });
  const pi = fakePi();
  makePiPassportExtension({ configFile: file })(pi as any);

  for (const ctx of [
    { hasUI: false, mode: "print" },
    { hasUI: true, mode: "rpc", ui: { select: async () => "Allow once" } },
    { hasUI: true, mode: "json", ui: { select: async () => "Allow once" } },
    {},
  ]) {
    const r = await pi.toolCall("browse_open", { url: "https://github.com" }, ctx);
    assert.equal(r?.block, true, `ctx ${JSON.stringify(ctx)} should be refused`);
    assert.match(r.reason, /only available in an interactive terminal/);
  }
  rmSync(dir, { recursive: true, force: true });
});

test("allowUnattended is the only way past that, and it is opt-in", async () => {
  const { dir, file } = tmpConfig({ allow: ["github.com"], allowUnattended: true });
  const pi = fakePi();
  makePiPassportExtension({ configFile: file })(pi as any);
  const r = await pi.toolCall("browse_open", { url: "https://github.com" }, { hasUI: false, mode: "print" });
  assert.equal(r, undefined, "explicitly configured unattended use is allowed through");
  rmSync(dir, { recursive: true, force: true });
});

test("reading a page is not gated; acting on one is", async () => {
  const { dir, file } = tmpConfig({ allow: ["github.com"] });
  const pi = fakePi();
  makePiPassportExtension({ configFile: file })(pi as any);

  // Reads pass straight through — that is the thing the user asked for.
  assert.equal(await pi.toolCall("browse_open", { url: "https://github.com" }, attendedCtx()), undefined);
  assert.equal(await pi.toolCall("browse_snapshot", {}, attendedCtx()), undefined);

  // An action with no answer defaults to Deny in the stub.
  const denied = await pi.toolCall("browse_act", { ref: "e1", action: "click" }, attendedCtx());
  assert.equal(denied?.block, true);
  assert.match(denied.reason, /declined/);

  // …and an approved one goes through.
  assert.equal(await pi.toolCall("browse_act", { ref: "e1", action: "click" }, attendedCtx(["Allow once"])), undefined);
  rmSync(dir, { recursive: true, force: true });
});

test("a UI that cannot be asked is a refusal, not an allow", async () => {
  const { dir, file } = tmpConfig({ allow: ["github.com"] });
  const pi = fakePi();
  makePiPassportExtension({ configFile: file })(pi as any);

  // hasUI true but no usable prompt: the fail-closed branch.
  const r = await pi.toolCall("browse_act", { ref: "e1", action: "click" }, { hasUI: true, mode: "tui", ui: {} });
  assert.equal(r?.block, true);
  assert.match(r.reason, /No approval UI/);

  // A prompt that throws must also deny.
  const thrown = await pi.toolCall("browse_act", { ref: "e1", action: "click" }, {
    hasUI: true, mode: "tui", ui: { select: async () => { throw new Error("ui gone"); } },
  });
  assert.equal(thrown?.block, true);
  rmSync(dir, { recursive: true, force: true });
});

test("turning confirmActions off is honoured, and is visible in status", async () => {
  const { dir, file } = tmpConfig({ allow: ["github.com"], confirmActions: false });
  const pi = fakePi();
  makePiPassportExtension({ configFile: file })(pi as any);
  assert.equal(await pi.toolCall("browse_act", { ref: "e1", action: "click" }, attendedCtx()), undefined);

  const lines: string[] = [];
  await pi.commands.passport.handler("status", { ui: { notify: (m: string) => lines.push(m) } });
  assert.match(lines.join("\n"), /actions run without asking/);
  rmSync(dir, { recursive: true, force: true });
});

test("/passport allow and revoke edit the grant the gate reads", async () => {
  const { dir, file } = tmpConfig();
  const pi = fakePi();
  makePiPassportExtension({ configFile: file })(pi as any);
  const notes: string[] = [];
  const ctx = { ui: { notify: (m: string) => notes.push(m) } };

  await pi.commands.passport.handler("allow github.com", ctx);
  assert.deepEqual(readConfig(file).allow, ["github.com"]);
  assert.equal(await pi.toolCall("browse_open", { url: "https://github.com" }, attendedCtx()), undefined);

  await pi.commands.passport.handler("revoke github.com", ctx);
  assert.deepEqual(readConfig(file).allow, []);
  const blocked = await pi.toolCall("browse_open", { url: "https://github.com" }, attendedCtx());
  assert.equal(blocked?.block, true, "a revoked grant takes effect immediately, without a restart");

  await pi.commands.passport.handler("allow githubcom com", ctx);
  assert.match(notes.join("\n"), /Rejected:/);
  assert.match(notes.join("\n"), /needs to be a full domain/);
  assert.match(notes.join("\n"), /registry suffix/);
  assert.deepEqual(readConfig(file).allow, [], "neither a bare word nor a registry suffix becomes a grant");
  rmSync(dir, { recursive: true, force: true });
});

test("/passport off clears every grant", async () => {
  const { dir, file } = tmpConfig({ allow: ["github.com", "google.com"] });
  const pi = fakePi();
  makePiPassportExtension({ configFile: file })(pi as any);
  await pi.commands.passport.handler("off", { ui: { notify: () => {} } });
  assert.deepEqual(readConfig(file).allow, []);
  rmSync(dir, { recursive: true, force: true });
});
