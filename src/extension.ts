// The extension: tools, the approval gate in front of them, and /browse.
//
// The gate is the half that matters. Pi's `tool_call` hook is the only place in this
// package that sees a ctx — and therefore the only place that can tell whether a human is
// present to approve anything. Two rules come out of that, and both fail closed:
//
//   No UI, no browsing. A run with nothing attached to answer a prompt — a routine, a
//   scheduled task, a channel bot — cannot be asked whether it meant to click "delete
//   account". It is also precisely the run whose prompt text nobody wrote by hand, which
//   makes "read a web page, then act on it with the user's live session" a complete
//   injection-to-account-takeover path. Unattended sessions are refused unless the user
//   has explicitly written allowUnattended into their config, and even that is documented
//   as a thing not to do.
//
//   Every acting call is approved. Reading a page the user granted is the thing they asked
//   for; sending, buying, posting and deleting are not, and from outside the page there is
//   no reliable way to tell a "Save draft" button from a "Send" one. So the human sees the
//   ref, the action, and the origin, and says yes or no.

import {
  DEFAULT_CONFIG, configPath, grant, readConfig, revoke, writeConfig, type BrowseConfig,
} from "./config.ts";
import { BROWSE_ACTING_TOOLS, BROWSE_TOOL_NAMES, makeBrowseTools } from "./tools.ts";
import { closeSession, currentSession, hookProcessExit } from "./session.ts";
import { browserLabel, resolveBrowser, type BrowserKey } from "./detect.ts";
import { grantsForUrl } from "./origins.ts";

export interface PiPassportOptions {
  /** Config file location. Defaults to ~/.pi/passport.json. */
  configFile?: string;
  /** Command name. Defaults to "passport". */
  command?: string;
}

type AnyPi = {
  registerTool?: (def: unknown) => void;
  registerCommand?: (name: string, spec: { description: string; handler: (args: string, ctx: any) => unknown }) => void;
  on?: (event: string, handler: (event: any, ctx: any) => unknown) => void;
};

const ACTING = new Set<string>(BROWSE_ACTING_TOOLS);
const OURS = new Set<string>(BROWSE_TOOL_NAMES);

export default function makePiPassportExtension(options: PiPassportOptions = {}) {
  const file = options.configFile ?? configPath();
  const commandName = options.command ?? "passport";
  const readCfg = (): BrowseConfig => readConfig(file);

  return (pi: AnyPi): void => {
    hookProcessExit();

    for (const tool of makeBrowseTools(readCfg)) pi.registerTool?.(tool);

    // ---------------------------------------------------------------------
    // The gate
    // ---------------------------------------------------------------------
    pi.on?.("tool_call", async (event: { toolName?: string; input?: Record<string, unknown> }, ctx: any) => {
      const name = String(event?.toolName ?? "");
      if (!OURS.has(name)) return;

      const cfg = readCfg();

      if (cfg.allow.length === 0) {
        return {
          block: true,
          reason:
            "Browsing as the user is not set up: no sites have been granted. The user can grant one " +
            `with \`/${commandName} allow <domain>\`. Do not retry until they have.`,
        };
      }

      // Attended-only. `hasUI` is Pi's own signal that a real UI context is attached; mode
      // catches the headless drivers that still carry a stub.
      const attended = !!ctx?.hasUI && ctx?.mode !== "rpc" && ctx?.mode !== "json";
      if (!attended && !cfg.allowUnattended) {
        return {
          block: true,
          reason:
            "Browsing with the user's real session is only available in an interactive terminal — " +
            "there is no one here to approve what happens on a page they are signed into. Use the " +
            "ordinary web tools for this run instead.",
        };
      }

      if (!ACTING.has(name) || !cfg.confirmActions) return;

      const session = currentSession();
      const url = session?.page?.url?.() ?? "";
      // "Allow all this session" is remembered per origin, not globally: approving a run
      // of clicks in one dashboard should not pre-approve the first action on whatever
      // page a link leads to next.
      if (sessionApprovals.has(sessionKey(url))) return;
      const granted = grantsForUrl(url, cfg.allow);
      const input = (event?.input ?? {}) as { ref?: string; action?: string; text?: string };
      const what = [
        `${input.action ?? "act"} ${input.ref ?? "?"}`,
        input.action === "fill" || input.action === "type" ? ` — "${String(input.text ?? "").slice(0, 60)}"` : "",
      ].join("");
      const where = granted.length ? `${url}  (signed in as you)` : url || "the current page";
      const title = `Browse: ${what}\n${where}`;

      // Same shape as the host's own permission prompts: select when it exists (three
      // answers read better than two), confirm as the fallback, deny when neither is
      // reachable — a UI we cannot ask through is not a UI.
      try {
        if (typeof ctx?.ui?.select === "function") {
          const choice = await ctx.ui.select(title, ["Allow once", "Allow all this session", "Deny"]);
          if (choice === "Allow all this session") { sessionApprovals.add(sessionKey(url)); return; }
          if (choice === "Allow once") return;
          return { block: true, reason: "The user declined that action." };
        }
        if (typeof ctx?.ui?.confirm === "function") {
          const ok = await ctx.ui.confirm("Browse", title);
          return ok ? undefined : { block: true, reason: "The user declined that action." };
        }
      } catch {
        return { block: true, reason: "Could not ask the user to approve that action, so it was not performed." };
      }
      return { block: true, reason: "No approval UI is available, so acting on the page was refused." };
    });

    // ---------------------------------------------------------------------
    // /browse
    // ---------------------------------------------------------------------
    pi.registerCommand?.(commandName, {
      description: `Browse as yourself: /${commandName} [status | allow <domain> | revoke <domain> | browser <name> | close | off]`,
      handler: async (args: string, ctx: any) => {
        const say = (m: string) => ctx?.ui?.notify?.(m, "info") ?? console.log(m);
        const parts = String(args ?? "").trim().split(/\s+/).filter(Boolean);
        const sub = (parts.shift() ?? "status").toLowerCase();
        const cfg = readCfg();

        if (sub === "allow") {
          if (parts.length === 0) return say(`Usage: /${commandName} allow <domain> [domain…]`);
          const { added, rejected } = grant(cfg, parts);
          writeConfig(cfg, file);
          const lines = [];
          if (added.length) {
            lines.push(
              `Granted: ${added.join(", ")}.`,
              "The agent can now act as you on those sites. Cookies for every other site stay out of",
              "the copy it browses with.",
            );
          }
          if (rejected.length) lines.push(`Rejected: ${rejected.join("; ")}.`);
          return say(lines.join("\n"));
        }

        if (sub === "revoke" || sub === "deny") {
          if (parts.length === 0) return say(`Usage: /${commandName} revoke <domain>`);
          const removed = revoke(cfg, parts);
          writeConfig(cfg, file);
          if (currentSession()) await closeSession();
          return say(
            removed.length
              ? `Revoked: ${removed.join(", ")}. The open session was closed and its copied profile deleted.`
              : "Nothing to revoke — none of those were granted.",
          );
        }

        if (sub === "browser") {
          const name = (parts[0] ?? "").toLowerCase();
          if (!name) { cfg.browser = null; writeConfig(cfg, file); return say("Browser choice cleared — the OS default will be used."); }
          if (!["chrome", "edge", "brave", "chromium"].includes(name)) {
            return say("Supported browsers: chrome, edge, brave, chromium.");
          }
          cfg.browser = name as BrowserKey;
          writeConfig(cfg, file);
          return say(`Will use ${browserLabel(cfg.browser)}.`);
        }

        if (sub === "close") {
          if (!currentSession()) return say("No browsing session is open.");
          await closeSession();
          return say("Session closed and the copied profile deleted.");
        }

        if (sub === "off") {
          cfg.allow = [];
          writeConfig(cfg, file);
          if (currentSession()) await closeSession();
          return say("All grants removed and the session closed. Browsing as you is off.");
        }

        // status
        const resolved = resolveBrowser(cfg.browser);
        const lines = [
          resolved.ok
            ? `Browser: ${browserLabel(resolved.value.browser)} — profile at ${resolved.value.dataDir}`
            : `Browser: unavailable — ${resolved.error}`,
          cfg.allow.length
            ? `Granted sites (${cfg.allow.length}): ${cfg.allow.join(", ")}`
            : `Granted sites: none. Add one with \`/${commandName} allow github.com\`.`,
          `Approve each action: ${cfg.confirmActions ? "yes" : "NO — actions run without asking"}`,
          `Unattended runs: ${cfg.allowUnattended ? "ALLOWED (not recommended)" : "refused"}`,
          cfg.includePasswords ? "Saved passwords: COPIED into the session profile" : "Saved passwords: not copied",
          currentSession() ? "Session: open" : "Session: closed",
          `Config: ${file}`,
        ];
        return say(lines.join("\n"));
      },
    });
  };
}

// Per-origin "allow all this session" approvals, held in memory only — they must not
// outlive the process, let alone reach disk.
const sessionApprovals = new Set<string>();
function sessionKey(url: string): string {
  try { return new URL(url).host; } catch { return url; }
}

export { DEFAULT_CONFIG };
