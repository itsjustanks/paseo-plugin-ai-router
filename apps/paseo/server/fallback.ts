import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  FALLBACK_MARK,
  FALLBACK_PENDING,
  fallbackCheck,
  fallbackSet,
} from "../shared/fallback";
import { readConnection, settingsDir } from "./store";

const planSchema = z.object({
  endpoint: z.string().url(),
  combo: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  models: z.tuple([
    z.string().regex(/^cc\//),
    z.string().regex(/^cx\//),
    z.string().regex(/^vag\//),
  ]),
});
type Plan = z.infer<typeof planSchema>;
const memberSchema = z
  .object({
    kind: z.literal("model"),
    id: z.string().optional(),
    model: z.string(),
    providerId: z.string(),
    weight: z.number().optional(),
    fallbackOnlyOnQuotaExhaustion: z.boolean().optional(),
  })
  .strict();
const comboSchema = z.object({
  name: z.string(),
  strategy: z.literal("priority"),
  config: z.object({}).strict(),
  models: z.array(memberSchema),
});
export function verifyCombo(plan: Plan, body: unknown) {
  const items = z.object({ combos: z.array(z.unknown()) }).parse(body).combos;
  const matches = items.filter(
    (x) => (x as { name?: string } | null)?.name === plan.combo,
  );
  const route = matches.length === 1 && comboSchema.safeParse(matches[0]).data;
  if (
    !route ||
    route.models.length !== 3 ||
    !route.models.every(
      (m, i) =>
        m.model === plan.models[i] &&
        m.providerId === m.model.split("/")[0] &&
        (i === 2 || m.fallbackOnlyOnQuotaExhaustion === true),
    )
  )
    throw Error("The quota-only route has changed. Check the host policy.");
}

async function checkedRoute() {
  const plan = planSchema.parse(
    JSON.parse(
      await readFile(join(settingsDir(), "quota-fallback.json"), "utf8").catch(
        () => {
          throw Error("Paid fallback has not been configured on this host.");
        },
      ),
    ),
  );
  const { connection } = await readConnection();
  const { endpoint, apiKey, token } = connection;
  if (
    !endpoint ||
    endpoint !== plan.endpoint ||
    connection.router !== "omniroute" ||
    !apiKey ||
    !token ||
    new URL(endpoint).protocol !== "https:"
  )
    throw Error(
      "The saved HTTPS router connection does not match the fallback policy.",
    );
  const read = async (path: string) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6500);
    try {
      const res = await fetch(endpoint + path, {
        headers: { Authorization: "Bearer " + token },
        redirect: "error",
        signal: controller.signal,
      });
      if (!res.ok) throw Error("Cannot verify the router's billing policy.");
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  };
  verifyCombo(plan, await read("/api/combos"));
  const keys = z
    .object({
      keys: z.array(
        z.object({
          isActive: z.boolean(),
          isBanned: z.boolean(),
          keyHash: z.string().nullable().optional(),
          forcedModel: z.string().nullable().optional(),
        }),
      ),
    })
    .parse(await read("/api/keys"));
  const hash = createHash("sha256").update(apiKey).digest("hex");
  const key = keys.keys.find((k) => k.keyHash === hash);
  if (
    !key ||
    !key.isActive ||
    key.isBanned ||
    (key.forcedModel !== null && key.forcedModel !== plan.combo)
  )
    throw Error("Cannot verify the inference key routing policy.");
  return { plan, apiKey };
}

function grantPath(id: string) {
  return join(settingsDir(), "fallback-chats", z.string().uuid().parse(id));
}
type Session = {
  agentId: string;
  provider: string;
  purpose: string;
  env: Record<string, string>;
  wrap?: readonly string[];
  background?: boolean;
};
export function fallbackLaunch<R extends Session>(
  req: R,
  plan: Plan,
  apiKey: string,
) {
  if (req.wrap?.length)
    throw Error("This session already has a launch wrapper.");
  // These scripts contain no user text. Endpoint, header and credential travel as separate environment entries.
  const env = {
    ...req.env,
    AI_ROUTER_FALLBACK_ENDPOINT: plan.endpoint,
    AI_ROUTER_FALLBACK_KEY: apiKey,
    AI_ROUTER_FALLBACK_COMBO: plan.combo,
  };
  const claude = [
    "unset CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY CLAUDE_CODE_USE_BEDROCK CLAUDE_CODE_USE_VERTEX CLAUDE_CODE_USE_FOUNDRY",
    'export ANTHROPIC_BASE_URL="$AI_ROUTER_FALLBACK_ENDPOINT" ANTHROPIC_AUTH_TOKEN="$AI_ROUTER_FALLBACK_KEY"',
    'export ANTHROPIC_CUSTOM_HEADERS="X-Route-Model: $AI_ROUTER_FALLBACK_COMBO" CLAUDE_CODE_DISABLE_FAST_MODE=1 CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1',
    "unset AI_ROUTER_FALLBACK_KEY",
    'exec "$@"',
  ].join("\n");
  const codex = [
    "exe=$1; shift",
    'case "${exe##*/}" in codex|codex-*) ;; *) exit 78 ;; esac',
    'exec "$exe" "$@" -c model_provider=quota-router -c "$AI_ROUTER_FALLBACK_CONFIG"',
  ].join("\n");
  return {
    ...req,
    env: {
      ...env,
      AI_ROUTER_FALLBACK_CONFIG:
        'model_providers.quota-router={name="Subscription fallback",base_url=' +
        JSON.stringify(plan.endpoint + "/v1") +
        ',env_key="AI_ROUTER_FALLBACK_KEY",wire_api="responses",http_headers={"X-Route-Model"=' +
        JSON.stringify(plan.combo) +
        "}}",
    },
    wrap: [
      "/bin/sh",
      "-c",
      req.provider === "claude" ? claude : codex,
      "ai-router-fallback",
    ] as const,
  };
}
export async function paidLaunch<R extends Session>(req: R) {
  if (
    req.purpose !== "interactive" ||
    req.background ||
    !["claude", "codex"].includes(req.provider) ||
    !z.string().uuid().safeParse(req.agentId).success ||
    !existsSync(grantPath(req.agentId))
  )
    return null;
  const { plan, apiKey } = await checkedRoute();
  return fallbackLaunch(req, plan, apiKey);
}
type Agent = {
  id: string;
  provider: string;
  status: string;
  metadata?: Record<string, unknown>;
  background?: boolean;
  archivedAt?: string;
  activeTurn?: unknown;
  pendingPermissions?: unknown[];
  backgroundWork?: { count?: number };
};
type Ref = {
  refresh(): Promise<{ agent: Agent } | null>;
  reload(): Promise<unknown>;
  setMetadata(patch: Record<string, string | null>): Promise<unknown>;
};
export function registerFallback(server: PluginServerContext) {
  const changing = new Set<string>();
  server.handle(fallbackCheck, async () => {
    const { plan } = await checkedRoute();
    return { combo: plan.combo, models: plan.models };
  });
  server.handle(fallbackSet, async ({ agentId, enabled, nonce }, { paseo }) => {
    if (changing.has(agentId))
      throw Error("A routing change is already in progress.");
    changing.add(agentId);
    try {
      const ref = paseo.agents.ref(agentId) as unknown as Ref;
      if (typeof ref.reload !== "function")
        throw Error("This host cannot reopen this chat.");
      if (enabled) await checkedRoute();
      const agent = (await ref.refresh())?.agent;
      if (
        !agent ||
        agent.id !== agentId ||
        agent.metadata?.["ai-router.route-request"] !== nonce ||
        agent.background ||
        agent.archivedAt ||
        !["claude", "codex"].includes(agent.provider) ||
        agent.activeTurn ||
        agent.pendingPermissions?.length ||
        agent.backgroundWork?.count ||
        !["idle", "error", "closed"].includes(agent.status)
      )
        throw Error(
          "Wait for this Claude or Codex chat to finish before changing its route.",
        );
      const path = grantPath(agentId);
      await ref.setMetadata({ [FALLBACK_PENDING]: agentId });
      if (enabled) {
        mkdirSync(join(settingsDir(), "fallback-chats"), {
          recursive: true,
          mode: 0o700,
        });
        writeFileSync(path, "1\n", { mode: 0o600 });
      } else rmSync(path, { force: true });
      try {
        await ref.reload();
        await ref.setMetadata({
          [FALLBACK_MARK]: enabled ? agentId : null,
          [FALLBACK_PENDING]: null,
        });
      } catch {
        // A timed-out reload has an unknown outcome. Keep the warning until a successful explicit retry.
        throw Error(
          "Paseo could not confirm the reload. Retry this chat’s route before sending.",
        );
      }
      return { enabled };
    } finally {
      changing.delete(agentId);
    }
  });
}
