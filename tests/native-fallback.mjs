// The server suite builds this artifact from the production modules before this test runs.
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { once } from "node:events";
import {
  gatewayRelay,
  subscriptionPool,
  quotaFailure,
} from "../apps/paseo/node_modules/.cache/server-test/entry.mjs";
const now = Date.parse("2030-01-01T10:00:00Z");
function account(family, used = 100) {
  return {
    family,
    auth: "subscription",
    status: "limited",
    disabled: false,
    usage: {
      fetchedAt: new Date(now - 1000).toISOString(),
      cached: false,
      error: null,
      windows: [
        {
          id: family === "claude" ? "seven_day" : "primary",
          usedPercent: used,
          resetsAt: new Date(now + 60000).toISOString(),
        },
      ],
    },
  };
}
const claude = account("claude"),
  codex = account("codex");
const pool = (...accounts) => subscriptionPool({ accounts }, now);
assert.equal(pool(claude, codex), "exhausted");
assert.equal(
  pool(claude, codex, { ...account("codex", 76), status: "ready" }),
  "available",
);
assert.equal(
  pool(claude, codex, {
    ...account("codex", 0),
    status: "ready",
    disabled: true,
  }),
  "exhausted",
);
for (const extra of [
  { ...codex, usage: null },
  { ...codex, status: "signed_out" },
  { ...codex, status: "checking" },
  { ...codex, usage: { ...codex.usage, cached: true } },
  { ...codex, usage: { ...codex.usage, error: "offline" } },
  {
    ...codex,
    usage: { ...codex.usage, fetchedAt: new Date(now - 181000).toISOString() },
  },
  {
    ...codex,
    usage: {
      ...codex.usage,
      windows: [
        { ...codex.usage.windows[0], resetsAt: new Date(now).toISOString() },
      ],
    },
  },
  {
    ...claude,
    usage: {
      ...claude.usage,
      windows: [{ ...claude.usage.windows[0], id: "weekly_fable" }],
    },
  },
])
  assert.equal(pool(claude, codex, extra), "unknown");
assert.equal(pool(claude), "unknown");
assert.equal(pool(), "unknown");
assert.equal(quotaFailure({ message: "You’ve hit your usage limit" }), true);
assert.equal(quotaFailure({ message: "401 Unauthorized" }), false);
assert.equal(quotaFailure({ message: "Too many requests" }), false);

let forwarded = 0,
  exhausted = true;
const capture = createServer((req, res) => {
  forwarded++;
  assert.equal(req.headers.authorization, "Bearer fixture-key");
  assert.equal(req.headers["x-route-model"], "quota-combo");
  assert.equal(req.headers.cookie, undefined);
  req.resume();
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write("data: first\n\n");
  res.end("data: done\n\n");
}).listen(0, "127.0.0.1");
await once(capture, "listening");
const upstream = "http://127.0.0.1:" + capture.address().port;
const relay = gatewayRelay(
  async (id) =>
    exhausted && id === "test"
      ? { endpoint: upstream, combo: "quota-combo", apiKey: "fixture-key" }
      : null,
  httpRequest,
);
try {
  const { endpoint, token } = await relay.open("test", "codex");
  const post = (path, key) =>
    fetch(endpoint + path, {
      method: "POST",
      headers: {
        authorization: "Bearer " + key,
        cookie: "ignored",
        "x-route-model": "ignored",
      },
      body: "{}",
    });
  assert.equal((await post("/v1/responses", "wrong")).status, 403);
  assert.equal((await post("/v1/models", token)).status, 404);
  assert.equal(
    await (await post("/v1/responses", token)).text(),
    "data: first\n\ndata: done\n\n",
  );
  exhausted = false;
  assert.equal((await post("/v1/responses", token)).status, 503);
  exhausted = true;
  relay.revoke("test");
  assert.equal((await post("/v1/responses", token)).status, 403);
  assert.equal(forwarded, 1);
} finally {
  relay.close();
  capture.close();
  capture.closeAllConnections();
}
console.log(
  "Native subscription pool, quota errors, streaming, recovery and revocation passed.",
);

import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
const { paidLaunch, registerFallback } = await import(
  "../apps/paseo/node_modules/.cache/server-test/entry.mjs"
);
const root = mkdtempSync(join(tmpdir(), "quota-grants-"));
process.env.PASEO_HOME = root;
const base = join(root, "plugin-settings", "ai-router");
mkdirSync(base, { recursive: true });
const plan = {
  endpoint: "https://router.invalid",
  combo: "quota-only",
  models: ["cc/a", "cx/b", "vag/c"],
};
writeFileSync(join(base, "quota-fallback.json"), JSON.stringify(plan));
writeFileSync(
  join(base, "connection.json"),
  JSON.stringify({
    endpoint: plan.endpoint,
    router: "omniroute",
    apiKey: "test",
    token: "fake",
  }),
);
global.fetch = async (url) =>
  new Response(
    JSON.stringify(
      url.endsWith("keys")
        ? {
            keys: [
              {
                isActive: true,
                isBanned: false,
                keyHash: createHash("sha256").update("test").digest("hex"),
                forcedModel: null,
              },
            ],
          }
        : {
            combos: [
              {
                name: "quota-only",
                strategy: "priority",
                config: {},
                models: plan.models.map((model, i) => ({
                  model,
                  kind: "model",
                  providerId: model.split("/")[0],
                  fallbackOnlyOnQuotaExhaustion: i < 2,
                })),
              },
            ],
          },
    ),
  );
const methods = {},
  events = {};
let reading = "available";
const readPool = async () => reading;
const cleanup = registerFallback(
  {
    handle: (rpc, cb) => (methods[rpc.name] = cb),
    on: (name, cb) => {
      events[name] = cb;
      return () => {};
    },
  },
  readPool,
);
const id = randomUUID(),
  other = randomUUID(),
  nonce = "for-this-composer",
  agent = {
    id,
    provider: "codex",
    status: "idle",
    metadata: { "ai-router.route-request": nonce },
  };
const req = { agentId: id, provider: "codex", env: {}, purpose: "interactive" };
let effective,
  opens = 0;
const ref = {
  refresh: async () => ({ agent }),
  setMetadata: async (p) => Object.assign(agent.metadata, p),
  reload: async () => {
    effective = await paidLaunch(req, readPool);
    opens++;
  },
};
const change = (enabled, who = nonce) =>
  methods["ai-router.fallback.set"](
    { agentId: id, enabled, nonce: who },
    { paseo: { agents: { ref: () => ref } } },
  );
const ctx = {
  paseo: {
    agents: { ref: () => ref, list: async () => ({ entries: [{ agent }] }) },
  },
};
const ended = () =>
  events["agent.turn_ended"](
    {
      agent,
      outcome: {
        kind: "failed",
        error: { code: "usage_limit_reached", message: "limit" },
      },
    },
    ctx,
  );
try {
  assert.equal(await paidLaunch(req, readPool), null);
  await assert.rejects(change(true, "wrong nonce"));
  agent.status = "running";
  await assert.rejects(change(true));
  agent.status = "idle";
  assert.equal(
    (await methods["ai-router.fallback.composer"]({ nonce }, ctx)).agentId,
    id,
  );
  await change(true);
  assert.equal(opens, 0);
  await ended();
  assert.equal(opens, 0);
  reading = "unknown";
  await ended();
  assert.equal(opens, 0);
  reading = "exhausted";
  agent.pendingPermissions = [{}];
  await ended();
  assert.equal(opens, 0);
  agent.pendingPermissions = [];
  await ended();
  assert.equal(opens, 1);
  assert.match(
    effective.env.AI_ROUTER_FALLBACK_ENDPOINT,
    /^http:\/\/127\.0\.0\.1:/,
  );
  assert.equal(await paidLaunch({ ...req, agentId: other }, readPool), null);
  assert.equal(
    await paidLaunch({ ...req, purpose: "history" }, readPool),
    null,
  );
  reading = "available";
  await events["agent.turn_ended"](
    { agent, outcome: { kind: "completed" } },
    ctx,
  );
  assert.equal(opens, 2);
  assert.equal(effective, null);
  await change(false);
  assert.equal(opens, 3);
  reading = "exhausted";
  await ended();
  assert.equal(opens, 3);
  assert.equal(await paidLaunch(req, readPool), null);
  console.log(
    "Per-chat consent, native first, unknown quota, busy chat, handoff, recovery and off passed.",
  );
} finally {
  cleanup();
  rmSync(root, { recursive: true, force: true });
}
