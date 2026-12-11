// The session_open rewrite is adapted from the 9Router Agent Link plugin's server/hooks.ts (MIT); see THIRD-PARTY-NOTICES.md.
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { Status } from "../shared/contracts";
import { CODEX_ROUTER_PROVIDER_ID, connectionProblem, routeBuiltinCodex, routeSession, sessionKind, withSessionHeader, type SessionKind } from "../shared/logic";
import { paidLaunch } from "./fallback";
import { agentOpened, forgetAgent } from "./alerts";
import { noteActivity } from "./provider";
import { adapterFor } from "./routers";
import { appendSessionLog, readConnection, readProviderEntries, readRoutingSettings } from "./store";

/** A launch re-uses a check this recent; otherwise it pings first (4s timeout). */
const LAUNCH_HEALTH_MAX_AGE_MS = 30_000;

let lastSession: Status["lastSession"] = null;
export const getLastSession = () => lastSession;

/** Every decision is logged once per session open, and kept for the Activity tab; nothing here ever prints a key. */
function record(agentId: string, kind: SessionKind, provider: string, routed: boolean, message: string, reason: string | null = null, tagged = false): void {
  lastSession = { at: new Date().toISOString(), agentId, kind, routed, message, reason };
  appendSessionLog({ at: lastSession.at, agentId, kind, provider, routed, reason, tagged });
  (routed ? console.log : console.warn)(`[ai-router] ${message}`);
}

/**
 * Puts the connection's URL and key into the environment of built-in Claude
 * sessions (while routing is on) and of sessions on the AI Router provider and
 * Codex via OmniRoute (whose entries carry only placeholders for the key).
 * Anything short of a keyed, healthy endpoint leaves a Claude session exactly
 * as Paseo built it. An AI Router session has no other way to work, so an
 * interactive one fails to open with the reason instead of reaching
 * OmniRoute without a key. Built-in Codex, while re-routed, gets the key under
 * the name its launch command expects (see routeBuiltinCodex).
 */
export function registerRoutingHooks(server: PluginServerContext): void {
  // Any agent activity is also the first chance after start to check the model sync.
  server.on("agent.turn_started", (_event, context) => noteActivity(context.paseo));
  registerAgentCleanup(server);
  server.before("agent.session_open", async ({ request }, context) => {
    noteActivity(context.paseo);
    agentOpened(request.agentId);
    const paid = await paidLaunch(request);
    if (paid) return paid;
    if (request.provider === "codex") return builtinCodex(request, context.paseo);
    const kind = sessionKind(request.provider);
    if (!kind) return request;
    const refuse = kind !== "claude" && request.purpose === "interactive";
    let skipped: string;
    try {
      const settings = await readRoutingSettings();
      if (kind === "claude" && !settings.routeAgents) return request;
      const resolved = await readConnection();
      // No point pinging an endpoint that cannot route anyway; routeSession names the problem.
      const health = connectionProblem(resolved) ? null : await adapterFor(resolved.connection.router).health(resolved.connection, LAUNCH_HEALTH_MAX_AGE_MS);
      const entries = kind === "codex" ? await readProviderEntries(context.paseo) : null;
      const codex = entries ? (request.provider === CODEX_ROUTER_PROVIDER_ID ? entries.codexRouter.baseUrl : entries.codex.baseUrl) : undefined;
      const decision = routeSession({ provider: request.provider, routeAgents: settings.routeAgents, resolved, health, codexBaseUrl: codex });
      if (decision.action === "ignore") return request;
      if (decision.action === "route") {
        // Claude Code sends ANTHROPIC_CUSTOM_HEADERS with every request: the session header links each one to this agent in OmniRoute's log.
        const tag = kind !== "codex";
        const env = tag ? { ...decision.env, ANTHROPIC_CUSTOM_HEADERS: withSessionHeader(request.env?.ANTHROPIC_CUSTOM_HEADERS, request.agentId) } : decision.env;
        record(request.agentId, kind, request.provider, true, `${kind} session ${request.agentId} (${request.reason}) routed through ${resolved.connection.endpoint}`, null, tag);
        return { ...request, env: { ...request.env, ...env } };
      }
      skipped = decision.reason;
    } catch (error) {
      skipped = `hook failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    record(request.agentId, kind, request.provider, false, `routing skipped for ${kind} session ${request.agentId} (${request.reason}): ${skipped}`, skipped);
    if (refuse) throw new Error(`AI Router cannot start this agent: ${skipped}. Fix it in the AI Router panel, or pick another provider.`);
    return request;
  });
}

type ClosedEvent = { agent?: { id?: unknown } };
type LifecycleOn = (name: string, handler: (event: ClosedEvent) => void) => unknown;

/**
 * A chat's chip alerts go as soon as Paseo closes or
 * archives it. `agent.closed` is Paseo 0.11.0-beta.4+; an older daemon throws
 * "Unknown lifecycle event" for it, and archiving still cleans up there.
 * Returns the events this daemon accepted.
 */
export function registerAgentCleanup(server: PluginServerContext): string[] {
  const on = server.on as unknown as LifecycleOn;
  const forget = (event: ClosedEvent) => {
    if (typeof event?.agent?.id === "string") forgetAgent(event.agent.id);
  };
  const accepted: string[] = [];
  for (const name of ["agent.closed", "agent.archived"]) {
    try {
      on.call(server, name, forget);
      accepted.push(name);
    } catch {
      // not on this daemon
    }
  }
  return accepted;
}

type OpenRequest = { agentId: string; provider: string; reason: string; env: Record<string, string> };

/** Built-in Codex: untouched unless its launch command is ours; then the key goes into its environment. */
async function builtinCodex<R extends OpenRequest>(request: R, paseo: Parameters<typeof readProviderEntries>[0]): Promise<R> {
  let skipped: string;
  try {
    const { builtinCodex: reroute } = await readProviderEntries(paseo);
    if (reroute.state !== "on") return request;
    const decision = routeBuiltinCodex({ reroute, resolved: await readConnection() });
    if (decision.action === "ignore") return request;
    if (decision.action === "route") {
      record(request.agentId, "codex", request.provider, true, `built-in codex session ${request.agentId} (${request.reason}) routed through ${reroute.baseUrl}`);
      return { ...request, env: { ...request.env, ...decision.env } };
    }
    skipped = decision.reason;
  } catch (error) {
    skipped = `hook failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  record(request.agentId, "codex", request.provider, false, `routing skipped for built-in codex session ${request.agentId} (${request.reason}): ${skipped}`, skipped);
  return request;
}
