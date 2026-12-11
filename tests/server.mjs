// Drives the real session_open hook, health checks, connection save, accounts,
// usage and the AI Router provider against a fake OmniRoute on a random port,
// with PASEO_HOME in a temp dir. The fake answers with the real 3.8.50 fixtures.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const plugin = join(here, "..", "apps", "paseo");
const build = spawnSync(process.execPath, [join(plugin, "node_modules", "vite", "bin", "vite.js"), "build", "--config", join(plugin, "tests", "server", "vite.config.mts")], { cwd: plugin, stdio: "inherit" });
if (build.status !== 0) process.exit(1);

const fixtures = JSON.parse(readFileSync(join(here, "fixtures", "omniroute-3.8.50.json"), "utf8")).responses;
const settingsFixtures = JSON.parse(readFileSync(join(here, "fixtures", "omniroute-3.8.51-settings.json"), "utf8")).responses;
const KEY = "sk-good-0123456789abcd";
const TOKEN = "oma_live_good";
const MANAGE = "sk-manage-0123456789ab";
const home = mkdtempSync(join(tmpdir(), "ai-router-home-"));
process.env.PASEO_HOME = home;
for (const name of ["AI_ROUTER_URL", "AI_ROUTER_KEY", "AI_ROUTER_TOKEN", "AI_ROUTER_CONSOLE_URL"]) delete process.env[name];
const settingsDir = join(home, "plugin-settings", "ai-router");

const week = structuredClone(fixtures["/api/usage/analytics?range=7d"].body);
week.byApiKey = [
  { apiKey: "daemon-b (k2)", apiKeyId: "k2", apiKeyName: "daemon-b", requests: 9, totalTokens: 1200, cost: 0 },
  { apiKey: "daemon-a (k1)", apiKeyId: "k1", apiKeyName: "daemon-a", requests: 4, totalTokens: 64141, cost: 0.00013 },
];
const catalogue = {
  object: "list",
  data: [
    { id: "cc/claude-opus-5-5", owned_by: "claude", root: "claude-opus-5-5", parent: null },
    { id: "claude/claude-opus-5-5", owned_by: "claude", root: "claude-opus-5-5", parent: "cc/claude-opus-5-5" },
    { id: "cc/claude-sonnet-5", owned_by: "claude", root: "claude-sonnet-5", parent: null },
    { id: "cx/gpt-5.6-sol", owned_by: "codex", root: "gpt-5.6-sol", parent: null },
    { id: "glm/glm-5.2", owned_by: "glm", root: "glm-5.2", parent: null },
  ],
};
/** What "Check all" says failed; a test swaps in a provider error that quotes a (synthetic) key. */
let batchError = "401 token expired";
const managed = {
  "/api/providers": fixtures["/api/providers"].body,
  "/api/rate-limits": fixtures["/api/rate-limits"].body,
  "/api/monitoring/health": fixtures["/api/monitoring/health"].body,
  "/api/provider-stats": fixtures["/api/provider-stats"].body,
  "/api/usage/analytics?range=7d": week,
  "/api/usage/analytics?range=1d": fixtures["/api/usage/analytics?range=7d"].body,
  "/api/usage/analytics?range=30d": week,
  "/api/keys": { keys: [{ id: "k1", name: "daemon-a", key: `${KEY.slice(0, 8)}****${KEY.slice(-4)}` }, { id: "k2", name: "daemon-b", key: "sk-zzzzz****0000" }] },
  "/api/usage/call-logs?status=error&limit=1&provider=claude": [{ status: 400, provider: "claude", error: "[400] messages.1.output_config: Extra inputs are not permitted" }],
};
for (const path of ["/api/settings", "/api/context/combos/default", "/api/analytics/compression", "/api/resilience", "/api/resilience/model-cooldowns", "/api/combos/auto"]) managed[path] = settingsFixtures[path].body;
const compressionSettings = { enabled: false, engines: { lite: { enabled: false }, caveman: { enabled: false, level: "full" } }, exclusions: [] };
const writes = [];
// /api/usage/analytics for any window: the week's capture, priced at API rates when asked (includeFlatRateEstimates).
const analyticsQueries = [];
const priced = (body) => ({ ...body, summary: { ...body.summary, totalCost: 42.5 }, byApiKey: (body.byApiKey ?? []).map((row) => ({ ...row, cost: row.apiKeyId === "k1" ? 30 : 12.5 })), byModel: (body.byModel ?? []).map((row) => ({ ...row, cost: 21.25 })) });
function analyticsAnswer(params) {
  analyticsQueries.push(Object.fromEntries(params));
  const base = params.get("range") === "1d" ? fixtures["/api/usage/analytics?range=7d"].body : week;
  return params.get("includeFlatRateEstimates") === "true" ? priced(base) : base;
}
// Health autopilot: Claude #1 is cooling down and its breaker is open; the actions carry OmniRoute's precondition hashes.
const CLAUDE_1 = fixtures["/api/providers"].body.connections[0].id;
const autopilotBody = { status: "warning", providers: [{ provider: "claude", issues: [
  { kind: "connection_cooldown", target: { provider: "claude", connectionId: CLAUDE_1 }, actions: [{ type: "clear_connection_cooldown", label: "Clear connection cooldown", risk: "medium", requiresConfirmation: true, target: { provider: "claude", connectionId: CLAUDE_1 }, preconditionsHash: "hash-cooldown-1" }, { type: "deactivate_connection", target: { provider: "claude", connectionId: CLAUDE_1 }, preconditionsHash: "hash-off" }] },
  { kind: "provider_circuit_open", target: { provider: "claude" }, actions: [{ type: "clear_provider_breaker", target: { provider: "claude" }, preconditionsHash: "hash-breaker" }] },
] }] };
// 0.5.0 reads: per-account health and expiry (read token), this key about itself (inference key), tunnels (manage key only).
managed["/api/providers/health-matrix"] = { providers: [{ provider: "claude", accounts: [{ connectionId: fixtures["/api/providers"].body.connections[0].id, isSynthetic: false, state: "healthy", issueCount: 0, models: [{ model: "claude-sonnet-5", status: "healthy", requests: 10, successes: 10 }] }] }] };
managed["/api/providers/expiration"] = { summary: { total: 0 }, list: [] };
const tunnelStatus = { cloudflared: { installed: true, running: false, publicUrl: null, phase: "stopped", lastError: null }, ngrok: { installed: false, running: false, publicUrl: null, phase: "not_installed" }, tailscale: { installed: true, running: false, tunnelUrl: null, phase: "stopped", enabled: false } };
const meStatus = { apiKey: { id: "k1", name: "daemon-a" }, usage: { cost: { period: "monthly", currency: "USD", usedUsd: 3.42, limitUsd: 50, remainingUsd: 46.58, usedPercent: 6.84, resetAt: "2026-10-01T00:00:00.000Z" }, tokens: { totalTokens: 1234567 } } };
/** Flip to make the fake router drop every connection, as a dead or unreachable one would. */
let routerDown = false;
/** Flip to list OmniRoute combos in /v1/models (and describe them to a read token). */
let withCombos = false;
/** 0.21.0 switch tests: a slow model list (ms), and one with no Codex account. */
let modelsDelayMs = 0;
let withoutCodex = false;
const COMBO_ENTRIES = [
  { id: "auto", owned_by: "combo", root: "auto" }, { id: "auto/coding", owned_by: "combo", root: "auto/coding" }, { id: "auto/fast", owned_by: "combo", root: "auto/fast" },
  { id: "team-review", owned_by: "combo", root: "team-review", display_name: "Team review", description: "Opus 5.5 first, GPT-6 Sol when Claude is busy" },
];
managed["/api/combos/auto"] = { combos: [{ id: "auto", name: "Auto", candidatePool: ["codex", "claude"] }, { id: "auto/coding", name: "Auto Coding", candidatePool: ["codex", "claude"] }, { id: "auto/fast", name: "Auto Fast", candidatePool: ["codex", "claude"] }] };
managed["/api/combos"] = { combos: [{ id: "0b1f6c2e-5a1d-4c3e-9f7a-2d8e6b4c1a90", name: "team-review", models: [{}, {}], strategy: "priority" }], total: 1 };

// Activity: OmniRoute's call log, newest first. Rows carry a request summary the plugin must never pass on.
const LEAK = "PROMPT-TEXT-MUST-NOT-LEAK";
let callLogBase = Date.now();
const callLogRows = () => [
  { id: "log-5", seconds: 50, status: 200, model: "claude-sonnet-5", requestedModel: "cc/claude-sonnet-5", provider: "claude", account: "someone@example.com", duration: 1840, tokens: { in: 12000, out: 800 }, apiKeyId: "k1", apiKeyName: "daemon-a", comboName: null, error: null, sessionTag: "paseo-agent-1", connectionId: fixtures["/api/providers"].body.connections.find((c) => c.provider === "claude").id },
  { id: "log-4", seconds: 40, status: 200, model: "gpt-5.6-sol", requestedModel: "cx/gpt-5.6-sol", provider: "codex", account: "other@example.com", duration: 2300, tokens: { in: 9000, out: 1500 }, apiKeyId: "k1", apiKeyName: "daemon-a", comboName: null, error: null, sessionTag: null },
  { id: "log-3", seconds: 30, status: 200, model: "gpt-5.6-sol", requestedModel: "auto/coding", provider: "codex", account: "other@example.com", duration: 2100, tokens: { in: 5000, out: 400 }, apiKeyId: "k2", apiKeyName: "daemon-b", comboName: "auto/coding", error: null, sessionTag: null },
  { id: "log-2", seconds: 20, status: 200, model: "glm-5.2", requestedModel: "cc/claude-opus-5-5", provider: "glm", account: null, duration: 900, tokens: { in: 3000, out: 200 }, apiKeyId: "k1", apiKeyName: "daemon-a", comboName: null, error: null, sessionTag: null },
  { id: "log-1", seconds: 10, status: 429, model: "claude-sonnet-5", requestedModel: "cc/claude-sonnet-5", provider: "claude", account: "someone@example.com", duration: 120, tokens: { in: 0, out: 0 }, apiKeyId: "k2", apiKeyName: "daemon-b", comboName: null, error: "[429] rate limited: try again in 30s", sessionTag: null },
].map(({ seconds, ...row }) => ({ ...row, timestamp: new Date(callLogBase + seconds * 1000).toISOString(), method: "POST", path: "/v1/messages", requestSummary: { text: LEAK }, hasRequestBody: true }));
const callLogQueries = [];
const like = (value, wanted) => String(value ?? "").toLowerCase().includes(String(wanted).toLowerCase());
function callLogAnswer(params) {
  callLogQueries.push(Object.fromEntries(params));
  let rows = callLogRows();
  if (params.get("status") === "error") rows = rows.filter((r) => r.status >= 400 || r.error);
  if (params.get("model")) rows = rows.filter((r) => like(r.model, params.get("model")) || like(r.requestedModel, params.get("model")));
  if (params.get("provider")) rows = rows.filter((r) => like(r.provider, params.get("provider")));
  if (params.get("apiKey")) rows = rows.filter((r) => like(r.apiKeyName, params.get("apiKey")) || like(r.apiKeyId, params.get("apiKey")));
  return rows.slice(0, Number(params.get("limit") ?? 50));
}
const decisions = {
  "log-2": {
    requestId: "log-2", routeType: "direct", confidence: "medium", summary: "Direct request served by glm/glm-5.2 after claude answered 503.",
    comboUsed: null, providerSelected: "glm", modelUsed: "glm-5.2",
    decision: { factors: [{ name: "Direct routing", value: "Direct provider request", status: "neutral", details: "No combo matched." }, { name: "Recent health", value: 0.4, status: "negative", details: "claude failed 3 of the last 5 requests." }], fallbacksTriggered: [{ id: "x", provider: "claude", model: "claude-opus-5-5", status: 503, reason: "upstream unavailable", timestamp: "2026-09-23T10:00:00.000Z" }] },
    selectedTarget: { provider: "glm", model: "glm-5.2", account: "team@example.com" },
    request: { path: "/v1/messages", requestedModel: "cc/claude-opus-5-5" },
    requestBody: LEAK, pipelinePayloads: { clientRequest: LEAK },
    limitations: ["Detailed request pipeline payloads were not persisted for this log entry."],
  },
};

/** Paths a web server's console lock (basic auth) answers before OmniRoute sees them, as Caddy does. */
const consoleLocked = new Set();
/** Every path the fake router was asked for, so a test can show one is never called. */
const requested = [];
const router = createServer((req, res) => {
  requested.push(req.url);
  if (routerDown) return req.socket.destroy();
  if (consoleLocked.has(req.url)) {
    res.writeHead(401, { "www-authenticate": 'Basic realm="restricted"', "content-type": "text/html" });
    return res.end("<html><body>401 Unauthorized</body></html>");
  }
  const auth = req.headers.authorization ?? "";
  const send = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  if (req.url === "/api/health/ping") return send(200, { status: "ok", timestamp: "t", latencyMs: 1 });
  const base = withoutCodex ? { ...catalogue, data: catalogue.data.filter((m) => m.owned_by !== "codex") } : catalogue;
  const listed = withCombos ? { ...base, data: [...COMBO_ENTRIES, ...base.data] } : base;
  if (req.url === "/v1/models" && modelsDelayMs) return void setTimeout(() => (auth === `Bearer ${KEY}` ? send(200, listed) : send(401, { error: { message: "Invalid API key" } })), modelsDelayMs);
  if (req.url === "/v1/models") return auth === `Bearer ${KEY}` ? send(200, listed) : send(401, { error: { message: "Invalid API key" } });
  // OmniRoute narrows the list itself for a plain key: only models with an active account.
  if (req.url === "/v1/models?configuredOnly=true") return auth === `Bearer ${KEY}` ? send(200, { ...listed, data: listed.data.filter((m) => m.owned_by !== "glm") }) : send(401, { error: { message: "Invalid API key" } });
  if (req.url === "/v1/me/status") return auth === `Bearer ${KEY}` ? send(200, meStatus) : auth === `Bearer ${MANAGE}` ? send(403, { error: "Forbidden" }) : send(401, { error: "Unauthorized" });
  if (req.url === "/v1/messages" && req.method === "POST") {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const { model } = JSON.parse(raw);
      if (auth !== `Bearer ${KEY}`) return send(401, { error: { message: "Invalid API key" } });
      if (model === "cc/claude-opus-5-5") return send(400, { type: "error", error: { type: "invalid_request_error", message: "Claude Code version 2.1.280 or newer is required" } });
      send(200, { type: "message", content: [{ type: "text", text: "p" }] });
    });
    return;
  }
  const manage = auth === `Bearer ${MANAGE}`;
  const refuse = () => (auth === `Bearer ${KEY}` ? send(403, { error: "API key lacks 'manage' scope. Enable it in the API Keys dashboard." }) : send(401, { error: "Unauthorized" }));
  if (req.method !== "GET" || req.url === "/api/settings/compression" || req.url.startsWith("/api/tunnels/")) {
    // Writes, and isAuthenticated routes, take a manage-scoped API key only (OmniRoute's own rule).
    if (!manage) return refuse();
    if (req.method === "GET") return req.url === "/api/settings/compression" ? send(200, compressionSettings) : send(200, tunnelStatus[req.url.split("/").pop()]);
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      writes.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : null });
      if (req.url === "/api/resilience/reset" && req.method === "POST") return send(200, { ok: true, resetCount: 2, message: "Reset 2 circuit breaker(s) and model lockouts" });
      if (/^\/api\/providers\/[^/]+\/test$/.test(req.url)) return send(200, { valid: true, latencyMs: 812, refreshed: false });
      if (/^\/api\/providers\/[^/]+\/refresh$/.test(req.url)) return send(200, { success: true, skipped: true, message: "Rotating-refresh provider: the token refreshes automatically on the next request." });
      if (req.url === "/api/providers/health-autopilot/actions") return send(200, { success: true, dryRun: false, action: JSON.parse(raw).type, target: JSON.parse(raw).target, changed: {} });
      if (req.url === "/api/usage/codex-reset-credit") return JSON.parse(raw).connectionId === "codex-2" ? send(409, { ok: false, code: "nothing_to_reset", error: "No exhausted Codex usage limit can be reset right now." }) : send(200, { ok: true, outcome: "reset" });
      if (req.url === "/api/providers/test-batch") return send(200, { mode: "all", results: [{ connectionId: "x", connectionName: "someone@example.com", valid: false, error: batchError }, { valid: true }], summary: { total: 2, passed: 1, failed: 1 } });
      if (req.url === "/api/tunnels/cloudflared") {
        tunnelStatus.cloudflared = { installed: true, running: true, publicUrl: "https://quiet-river-demo.trycloudflare.com", phase: "running", lastError: null };
        return send(200, { success: true, action: "enable", status: tunnelStatus.cloudflared });
      }
      send(200, { ok: true });
    });
    return;
  }
  if (req.url === "/api/monitoring/health" && auth !== `Bearer ${TOKEN}` && !manage) return send(200, { status: "healthy" });
  const url = new URL(req.url, "http://fake");
  if (url.pathname === "/api/usage/call-logs" && url.searchParams.get("excludeTests") === "1") return auth === `Bearer ${TOKEN}` || manage ? send(200, callLogAnswer(url.searchParams)) : send(401, { error: "Invalid or expired access token" });
  if (url.pathname.startsWith("/api/routing/decisions/")) {
    if (auth !== `Bearer ${TOKEN}` && !manage) return send(401, { error: "Invalid or expired access token" });
    const found = decisions[decodeURIComponent(url.pathname.split("/").pop())];
    return found ? send(200, found) : send(404, { error: "Routing decision not found" });
  }
  if (url.pathname === "/api/usage/analytics") return auth === `Bearer ${TOKEN}` || manage ? send(200, analyticsAnswer(url.searchParams)) : send(401, { error: "Invalid or expired access token" });
  if (url.pathname === "/api/providers/health-autopilot") return auth === `Bearer ${TOKEN}` || manage ? send(200, autopilotBody) : send(401, { error: "Invalid or expired access token" });
  if (managed[req.url]) return auth === `Bearer ${TOKEN}` || manage ? send(200, managed[req.url]) : req.url === "/api/settings" && auth === `Bearer ${KEY}` ? refuse() : send(401, { error: "Invalid or expired access token" });
  send(404, { error: "not found" });
});
await new Promise((resolve) => router.listen(0, "127.0.0.1", resolve));
const LIVE = `http://127.0.0.1:${router.address().port}`;
const dead = createServer();
await new Promise((resolve) => dead.listen(0, "127.0.0.1", resolve));
const DEAD = `http://127.0.0.1:${dead.address().port}`;
await new Promise((resolve) => dead.close(resolve));

let passed = 0;
try {
  const server = await import(join(plugin, "node_modules", ".cache", "server-test", "entry.mjs"));
  // Both CLI wrappers keep the requested model on the wire and pin only the routing header.
  const plan = { endpoint: "https://example.invalid", combo: "quota-only", models: ["cc/opus", "cx/sol", "vag/sol"] };
  const members = plan.models.map((model, i) => ({kind:"model",model,providerId:model.split("/")[0],fallbackOnlyOnQuotaExhaustion:i<2}));
  const fixture = models => ({combos:[{name:plan.combo,strategy:"priority",config:{},models}]});
  server.verifyCombo(plan,fixture(members));
  for (const unsafe of [members.slice(1), [...members].reverse(), members.map((m,i)=>i===1?{...m,fallbackOnlyOnQuotaExhaustion:false}:m)]) {
    assert.throws(()=>server.verifyCombo(plan,fixture(unsafe)));
  }
  for (const provider of ["claude","codex"]) {
    const req = {provider, agentId:"example", purpose:"interactive",env:{KEEP:"yes"}};
    const routed = server.fallbackLaunch(req,plan,KEY);
    assert.equal(routed.env.KEEP,"yes");
    assert.equal(routed.wrap.join(" ").includes(KEY),false);
    assert.throws(()=>server.fallbackLaunch({...req,wrap:["/bin/false"]},plan,KEY));
  }
  passed++;
  let providers = {};
  const patches = [];
  const paseo = {
    config: {
      get: async () => ({ config: { providers } }),
      patch: async (patch) => {
        patches.push(patch);
        providers = { ...providers, ...(patch.providers ?? {}) };
        for (const id of patch.removeProviders ?? []) delete providers[id];
        return {};
      },
    },
    providers: { refresh: async () => ({}) },
  };
  let hook;
  server.registerRoutingHooks({ before: (name, handler) => { if (name === "agent.session_open") hook = handler; }, on() {} });
  const open = (provider, purpose = "interactive") => {
    const request = { agentId: "agent-1", workspaceId: null, provider, cwd: "/tmp", reason: "create", purpose, env: { KEEP: "1" } };
    return hook({ request }, { paseo, signal: new AbortController().signal }).then((result) => ({ request, result }));
  };
  const routing = (on) => { mkdirSync(settingsDir, { recursive: true }); writeFileSync(join(settingsDir, "routing.json"), JSON.stringify({ version: 1, values: { routeAgents: on } })); };

  // Fresh install: no settings, no connection.
  let { request, result } = await open("claude");
  assert.equal(result, request, "a fresh install changes nothing about how agents launch");
  assert.equal(server.getLastSession(), null);
  passed += 1;

  // Env seeds a connection but never turns routing on.
  process.env.AI_ROUTER_URL = LIVE;
  process.env.AI_ROUTER_KEY = KEY;
  ({ request, result } = await open("claude"));
  assert.equal(result, request, "env alone does not route");
  passed += 1;

  routing(true);
  delete process.env.AI_ROUTER_KEY;
  ({ request, result } = await open("claude"));
  assert.equal(result, request);
  assert.match(server.getLastSession().message, new RegExp(`routing skipped for claude session agent-1 \\(create\\): no API key set for ${LIVE}`));
  assert.equal(server.getLastSession().reason, `no API key set for ${LIVE}`, "the reason is kept for the panel's plain line");
  // The AI Router provider has no other way to work: it refuses, with the reason.
  await assert.rejects(open("ai-router"), new RegExp(`AI Router cannot start this agent: no API key set for ${LIVE}`));
  ({ request, result } = await open("ai-router", "history"));
  assert.equal(result, request, "loading history never fails");
  passed += 1;

  process.env.AI_ROUTER_URL = DEAD;
  process.env.AI_ROUTER_KEY = KEY;
  ({ request, result } = await open("claude"));
  assert.equal(result, request, "a dead endpoint is never written into the launch");
  assert.match(server.getLastSession().message, new RegExp(`${DEAD} is down: connection refused at ${DEAD}/api/health/ping`));
  await assert.rejects(open("ai-router"), /is down: connection refused/);
  passed += 1;

  process.env.AI_ROUTER_URL = `${LIVE}/v1`;
  ({ result } = await open("claude"));
  const routedEnv = { KEEP: "1", ANTHROPIC_BASE_URL: LIVE, ANTHROPIC_AUTH_TOKEN: KEY, CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1", CLAUDE_CODE_DISABLE_FAST_MODE: "1", ANTHROPIC_CUSTOM_HEADERS: "x-omniroute-session-id: paseo-agent-1" };
  assert.deepEqual(result.env, routedEnv, "the session header links this agent's requests in OmniRoute's log");
  ({ result } = await open("ai-router"));
  assert.deepEqual(result.env, routedEnv);
  ({ request, result } = await open("codex"));
  assert.equal(result, request, "built-in Codex is never touched");
  // Headers the person set are kept; the session line is added after them.
  const own = { agentId: "agent-9", workspaceId: null, provider: "claude", cwd: "/tmp", reason: "create", purpose: "interactive", env: { ANTHROPIC_CUSTOM_HEADERS: "X-Team: blue" } };
  result = await hook({ request: own }, { paseo, signal: new AbortController().signal });
  assert.equal(result.env.ANTHROPIC_CUSTOM_HEADERS, "X-Team: blue\nx-omniroute-session-id: paseo-agent-9");
  assert.equal(own.env.ANTHROPIC_CUSTOM_HEADERS, "X-Team: blue", "Paseo's request is not changed in place");
  passed += 1;

  // Every decision lands in the session log: private to the daemon's user, newest last, survives a restart.
  const logPath = join(settingsDir, "sessions.json");
  assert.equal(statSync(logPath).mode & 0o777, 0o600);
  const logged = JSON.parse(readFileSync(logPath, "utf8"));
  assert.deepEqual(logged.slice(-3).map((e) => [e.agentId, e.provider, e.routed, e.tagged]), [["agent-1", "claude", true, true], ["agent-1", "ai-router", true, true], ["agent-9", "claude", true, true]]);
  const skipped = logged.find((e) => !e.routed && e.kind === "claude");
  assert.equal(skipped.reason, `no API key set for ${LIVE}`, "a skipped session keeps its reason");
  assert.equal(JSON.stringify(logged).includes(KEY), false, "no key in the log");
  const quiet = console.log;
  console.log = () => {};
  for (let i = 0; i < 205; i += 1) await hook({ request: { ...own, agentId: `agent-many-${i}`, env: {} } }, { paseo, signal: new AbortController().signal });
  console.log = quiet;
  assert.equal(server.readSessionLog().length, 200, "the log keeps the last 200");
  server.forgetSessionLog();
  const reread = server.readSessionLog();
  assert.deepEqual([reread.length, reread[0].agentId, reread.at(-1).agentId], [200, "agent-many-5", "agent-many-204"], "read back from disk after a restart, oldest dropped");
  passed += 1;

  // Test connection: key proof, token proof, and nothing saved on failure.
  assert.equal((await server.testConnection({ endpoint: LIVE, apiKey: KEY, token: null })).message, "reachable, key accepted, 5 models");
  assert.equal((await server.testConnection({ endpoint: LIVE, apiKey: "sk-bad", token: null })).message, "401 — key rejected: Invalid API key");
  assert.equal((await server.testConnection({ endpoint: LIVE, apiKey: KEY, token: TOKEN })).message, "reachable, key accepted, 5 models · OmniRoute 3.8.50");
  assert.equal((await server.testConnection({ endpoint: DEAD, apiKey: KEY, token: null })).message, `connection refused at ${DEAD}/api/health/ping`);
  passed += 1;

  // Accounts and usage need the read token, and say so.
  let accounts = await server.handleAccounts({ refresh: true });
  assert.equal(accounts.state, "no-token");
  assert.match(accounts.message, /Settings → Access Tokens, scope: read/);
  assert.equal((await server.handleUsage({ refresh: true })).state, "no-token");
  server.AccountsSchema.parse(accounts);
  server.UsageSchema.parse(await server.handleUsage({ refresh: true }));
  passed += 1;

  process.env.AI_ROUTER_TOKEN = "oma_live_bad";
  accounts = await server.handleAccounts({ refresh: true });
  assert.equal(accounts.state, "error");
  assert.equal(accounts.message, "Accounts: 401 — read token rejected: Invalid or expired access token");
  assert.equal((await server.handleUsage({ refresh: true })).message, "Usage: 401 — read token rejected: Invalid or expired access token");
  server.AccountsSchema.parse(accounts);
  server.UsageSchema.parse(await server.handleUsage({ refresh: true }));
  passed += 1;

  process.env.AI_ROUTER_TOKEN = TOKEN;
  accounts = await server.handleAccounts({ refresh: true });
  assert.equal(accounts.state, "ok");
  assert.deepEqual(accounts.accounts.map((a) => [a.shortName, a.state]), [["Claude #1", "healthy"], ["Codex #1", "healthy"], ["Codex #2", "healthy"]]);
  assert.deepEqual(accounts.notes, ["Quota bars unavailable: 404 — /api/usage/provider-limits not found; is OmniRoute older than 3.8?"], "a missing part is named, the rest still shows");
  assert.equal(accounts.router.breakers.text, "No provider paused");
  analyticsQueries.length = 0;
  const usage = await server.handleUsage({ refresh: true });
  assert.equal(usage.state, "ok");
  assert.equal(usage.range, "7d", "a week unless asked");
  assert.equal(usage.totals.requests, 4);
  assert.deepEqual(usage.providerTrend.providers, ["Claude", "Codex"]);
  assert.equal(usage.trend.length, 7);
  assert.deepEqual(analyticsQueries, [{ range: "7d" }, { range: "7d", includeFlatRateEstimates: "true" }], "two reads per window: billed, and at API prices");
  assert.equal(usage.valueTotal, 42.5);
  assert.equal(usage.ownKey, "daemon-a");
  assert.deepEqual(usage.byKey.map((r) => [r.id, r.label, r.tokens, r.cost, r.value, r.thisDaemon]), [["k1", "daemon-a", 64141, 0.00013, 30, true], ["k2", "daemon-b", 1200, 0, 12.5, false]], "most tokens first, with value and billed cost");
  assert.ok(usage.byModel.every((row) => row.value === 21.25), "each model carries its value");
  // The panel polls every 5 minutes; inside that, the same window is never asked again.
  await server.handleUsage({});
  assert.equal(analyticsQueries.length, 2, "cached for 5 minutes");
  // Today: from the viewer's midnight, sent as OmniRoute's startDate.
  const midnight = new Date(Date.now() - 3 * 3_600_000).toISOString();
  const today = await server.handleUsage({ refresh: true, range: "today", start: midnight });
  server.UsageSchema.parse(today);
  assert.deepEqual([today.range, today.window.start, today.window.end], ["today", midnight, null]);
  assert.deepEqual(analyticsQueries.slice(2).map((q) => q.startDate), [midnight, midnight]);
  // Custom dates: start and end, each its own cache.
  const custom = await server.handleUsage({ range: "custom", start: "2026-09-20T00:00:00.000Z", end: "2026-09-22T23:59:59.999Z" });
  assert.deepEqual([custom.window.days, custom.trend.map((d) => d.date)], [3, ["2026-09-20", "2026-09-21", "2026-09-22"]]);
  assert.deepEqual(analyticsQueries.at(-1), { startDate: "2026-09-20T00:00:00.000Z", endDate: "2026-09-22T23:59:59.999Z", includeFlatRateEstimates: "true" });
  const before = analyticsQueries.length;
  const backwards = await server.handleUsage({ range: "custom", start: "2026-09-22T00:00:00.000Z", end: "2026-09-20T00:00:00.000Z" });
  assert.deepEqual([backwards.state, backwards.message], ["error", "The end date is before the start date."]);
  server.UsageSchema.parse(backwards);
  assert.equal(analyticsQueries.length, before, "a bad window never reaches the router");
  // One key's models: only when asked, narrowed to that key, priced at API rates, cached.
  const keyModels = await server.handleUsageKey({ keyId: "k1", range: "7d" });
  server.UsageKeySchema.parse(keyModels);
  assert.equal(keyModels.state, "ok");
  assert.deepEqual(analyticsQueries.at(-1), { range: "7d", apiKeyIds: "k1", includeFlatRateEstimates: "true" });
  assert.deepEqual(keyModels.models.map((m) => [m.label, m.value]), [["claude-sonnet-5", 21.25], ["gpt-5.6-terra", 21.25]]);
  await server.handleUsageKey({ keyId: "k1", range: "7d" });
  assert.equal(analyticsQueries.length, before + 1, "the drill-down is cached too");
  passed += 1;

  // The AI Router provider: models of active accounts only, the key never written, the old Codex entry removed.
  providers = { "ai-router-codex": { extends: "codex", env: { OPENAI_BASE_URL: `${LIVE}/v1`, OPENAI_API_KEY: "set-at-launch-by-ai-router" } } };
  const synced = await server.handleAiProvider({ enabled: true }, { paseo });
  assert.deepEqual(synced, { ok: true, message: "Synced 3 models to Paseo (Claude 2 · Codex 1). Removed the old AI Router Codex provider." });
  assert.deepEqual(Object.keys(providers), ["ai-router"]);
  assert.deepEqual(providers["ai-router"].models.map((m) => m.label), ["Claude · Opus 5.5", "Claude · Sonnet 5", "Codex · GPT-5.6 Sol"]);
  assert.equal(JSON.stringify(patches).includes(KEY), false, "the key never lands in Paseo's config");
  // A shared user has only the key: OmniRoute narrows the list itself (?configuredOnly=true).
  delete process.env.AI_ROUTER_TOKEN;
  assert.deepEqual(await server.handleAiProvider({ enabled: true }, { paseo }), { ok: true, message: "Synced 3 models to Paseo (Claude 2 · Codex 1)." });
  assert.deepEqual(providers["ai-router"].models.map((m) => m.id), ["cc/claude-opus-5-5", "cc/claude-sonnet-5", "cx/gpt-5.6-sol"], "glm has no active account, so it is not listed");
  process.env.AI_ROUTER_TOKEN = TOKEN;
  passed += 1;

  // A model the router refuses shows the upstream words.
  assert.deepEqual(await server.handleModelTest({ model: "cc/claude-opus-5-5" }), { ok: false, message: "cc/claude-opus-5-5: 400 — /v1/messages failed: Claude Code version 2.1.280 or newer is required" });
  assert.match((await server.handleModelTest({ model: "cx/gpt-5.6-sol" })).message, /^cx\/gpt-5\.6-sol answered in \d+ ms$/);
  passed += 1;

  const rejected = await server.handleConnectionTest({ endpoint: LIVE, apiKey: "sk-bad" }, { paseo });
  assert.deepEqual(rejected, { ok: false, saved: false, message: "401 — key rejected: Invalid API key. Nothing was saved." });
  const saved = await server.handleConnectionTest({ endpoint: `${LIVE}/`, apiKey: KEY, token: TOKEN }, { paseo });
  assert.equal(saved.saved, true);
  assert.match(saved.message, /Saved\. Synced 3 models to Paseo/, "saving refreshes an existing AI Router provider");
  assert.equal(statSync(join(settingsDir, "connection.json")).mode & 0o777, 0o600, "the saved key is private to the daemon's user");
  passed += 1;

  // Router settings: read with the read token, read-only until a manage key is saved.
  let settings = await server.handleSettings({ refresh: true });
  server.RouterSettingsSchema.parse(settings);
  assert.equal(settings.canEdit, false);
  assert.deepEqual(settings.items.map((i) => [i.id, i.value]), [["breakers", "None paused"], ["preferClaudeCode", "On"], ["routing", "fallback"]], "compression has its own card");
  assert.deepEqual(await server.handleSettingApply({ id: "compression", on: true }), { ok: false, message: "Add a manage key first, or change this in OmniRoute's dashboard." });
  const badManage = await server.handleConnectionTest({ endpoint: LIVE, manageKey: KEY }, { paseo });
  assert.match(badManage.message, /manage key: 403 — manage key not allowed on \/api\/settings: API key lacks 'manage' scope.*Nothing was saved\.$/);
  assert.equal(badManage.saved, false, "a rejected manage key is not kept");
  const badToken = await server.handleConnectionTest({ endpoint: LIVE, token: "oma_live_bad" }, { paseo });
  assert.equal(badToken.saved, false, "a rejected read token is not kept");
  assert.match(badToken.message, /read token: token not accepted/);
  const goodManage = await server.handleConnectionTest({ endpoint: LIVE, manageKey: MANAGE }, { paseo });
  assert.match(goodManage.message, /manage key accepted/);
  settings = await server.handleSettings({ refresh: true });
  assert.equal(settings.canEdit, true);
  passed += 1;

  // Writes go out with the manage key and exactly the payloads OmniRoute's schemas take.
  assert.deepEqual(await server.handleSettingApply({ id: "compression", on: true }), { ok: true, message: "Compression turned on." });
  assert.deepEqual(await server.handleSettingApply({ id: "preferClaudeCode", on: false }), { ok: true, message: "Prefer Claude Code for bare Claude names turned off." });
  assert.deepEqual(await server.handleSettingApply({ id: "breakers" }), { ok: true, message: "Reset 2 circuit breaker(s) and model lockouts" });
  assert.deepEqual(writes, [
    { method: "PUT", url: "/api/settings/compression", body: { enabled: true, engines: { lite: { enabled: true }, caveman: { enabled: false, level: "full" } } } },
    { method: "PATCH", url: "/api/settings", body: { preferClaudeCodeForUnprefixedClaudeModels: false } },
    { method: "POST", url: "/api/resilience/reset", body: null },
  ]);
  passed += 1;

  // OmniRoute pausing Claude is said plainly, with the error that tripped it.
  managed["/api/monitoring/health"] = { ...fixtures["/api/monitoring/health"].body, circuitBreakers: { open: 1, halfOpen: 0, degraded: 0, closed: 1, total: 2 }, providerBreakers: [{ provider: "claude", state: "OPEN", failureCount: 8, retryAfterMs: 30000 }] };
  const pausedAccounts = await server.handleAccounts({ refresh: true });
  server.AccountsSchema.parse(pausedAccounts);
  assert.deepEqual(pausedAccounts.router.paused, [{ provider: "claude", retryAfterMs: 30000, lastError: "[400] messages.1.output_config: Extra inputs are not permitted", canResume: true }], "OmniRoute offers to clear this breaker, so Resume now shows");
  const pausedStatus = await server.handleStatus({ refresh: true }, { paseo });
  assert.deepEqual(pausedStatus.health.paused, ["claude"], "the status call carries the open breaker from its own health read");
  assert.equal(pausedAccounts.router.breakers.text, "Claude paused");
  managed["/api/monitoring/health"] = fixtures["/api/monitoring/health"].body;
  passed += 1;

  // Saved settings win over env; status never carries a secret.
  process.env.AI_ROUTER_URL = DEAD;
  const status = await server.handleStatus({ refresh: true }, { paseo });
  assert.equal(status.connection.source, "saved");
  assert.equal(status.connection.endpoint, LIVE);
  assert.deepEqual(status.connection.apiKey, { present: true, last4: "abcd" });
  assert.equal(status.health.version, "3.8.50");
  assert.deepEqual([status.aiProvider.present, status.aiProvider.modelCount, status.aiProvider.legacyCodex], [true, 3, false]);
  assert.deepEqual(status.aiProvider.tests.map((t) => [t.model, t.ok]).sort(), [["cc/claude-opus-5-5", false], ["cx/gpt-5.6-sol", true]]);
  // Paseo validates every RPC answer against its contract on both sides.
  server.StatusSchema.parse(status);
  server.AccountsSchema.parse(await server.handleAccounts({ refresh: true }));
  server.UsageSchema.parse(await server.handleUsage({ refresh: true }));
  server.AccountsSchema.parse(await server.handleAccounts({ refresh: false }));
  assert.deepEqual(status.connection.manageKey, { present: true, last4: "89ab" });
  assert.equal(status.connection.router, "omniroute");
  assert.equal(status.aiProvider.summary, "Claude 2 · Codex 1");
  for (const secret of [KEY, TOKEN, MANAGE]) {
    for (const payload of [status, await server.handleSettings({ refresh: true }), await server.handleAccounts({ refresh: true }), await server.handleUsage({ refresh: true })]) {
      assert.equal(JSON.stringify(payload).includes(secret), false, "no secret reaches the client");
    }
  }
  passed += 1;

  // ------------------------------------------------ auto-sync on plugin start
  // Each scenario loads a fresh copy of the server code (a fresh plugin process) with its own PASEO_HOME.
  const entryUrl = pathToFileURL(join(plugin, "node_modules", ".cache", "server-test", "entry.mjs")).href;
  for (const name of ["AI_ROUTER_URL", "AI_ROUTER_KEY", "AI_ROUTER_TOKEN"]) delete process.env[name];
  const fresh = async (label, connection, state) => {
    const dir = mkdtempSync(join(tmpdir(), `ai-router-${label}-`));
    process.env.PASEO_HOME = dir;
    const settings = join(dir, "plugin-settings", "ai-router");
    mkdirSync(settings, { recursive: true });
    writeFileSync(join(settings, "connection.json"), JSON.stringify(connection));
    if (state) writeFileSync(join(settings, "sync-state.json"), JSON.stringify(state));
    const logs = [];
    const box = { providers: {}, profiles: [], patches: [] };
    const api = {
      config: {
        get: async () => ({ config: { providers: box.providers, agentProfiles: box.profiles } }),
        patch: async (patch) => {
          box.patches.push(patch);
          const next = { ...box.providers };
          for (const [id, entry] of Object.entries(patch.providers ?? {})) next[id] = { ...next[id], ...entry };
          for (const id of patch.removeProviders ?? []) delete next[id];
          box.providers = next;
          // Paseo takes agentProfiles as the whole list.
          if (patch.agentProfiles) box.profiles = patch.agentProfiles;
          return {};
        },
      },
      providers: { refresh: async () => ({}) },
    };
    const mod = await import(`${entryUrl}?${label}`);
    const original = console.log;
    console.log = (...args) => logs.push(args.join(" "));
    return { mod, api, box, logs, dir, restore: () => (console.log = original) };
  };
  const full = { router: "omniroute", endpoint: LIVE, apiKey: KEY, token: TOKEN };

  {
    const t = await fresh("start-no-provider", full);
    t.mod.noteActivity(t.api); // the first RPC or hook after the plugin loads
    await t.mod.checkAutoSync(t.api); // wait for the background run
    t.mod.noteActivity(t.api);
    await t.mod.checkAutoSync(t.api);
    t.restore();
    assert.equal(t.box.patches.length, 1, "synced exactly once");
    assert.deepEqual(t.box.providers["ai-router"].models.map((m) => m.id), ["cc/claude-opus-5-5", "cc/claude-sonnet-5", "cx/gpt-5.6-sol"]);
    assert.deepEqual(t.logs, ["[ai-router] synced 3 models (Claude 2 · Codex 1)"]);
    const status = await t.mod.handleStatus({}, { paseo: t.api });
    assert.match(status.aiProvider.lastSync.message, /^Synced 3 models to Paseo/, "the panel shows the auto-sync");
    passed += 1;
  }
  {
    // Already what OmniRoute lists: left alone. One model more at OmniRoute: rewritten on the next check.
    const t = await fresh("start-current-provider", full);
    await t.mod.checkAutoSync(t.api);
    const before = t.box.patches.length;
    await t.mod.checkAutoSync(t.api);
    assert.equal(t.box.patches.length, before, "an entry that matches OmniRoute is not rewritten");
    t.box.providers["ai-router"] = { ...t.box.providers["ai-router"], models: t.box.providers["ai-router"].models.slice(1) };
    await t.mod.checkAutoSync(t.api);
    t.restore();
    assert.equal(t.box.patches.length, before + 1, "a model missing from the entry is added by itself");
    passed += 1;
  }
  {
    const t = await fresh("start-no-token", { ...full, token: null });
    t.mod.noteActivity(t.api);
    await t.mod.checkAutoSync(t.api);
    t.restore();
    assert.equal(t.box.patches.length, 1, "a key alone is enough to sync");
    assert.deepEqual(t.box.providers["ai-router"].models.map((m) => m.id), ["cc/claude-opus-5-5", "cc/claude-sonnet-5", "cx/gpt-5.6-sol"]);
    passed += 1;
  }
  {
    const t = await fresh("removed", full);
    t.box.providers = { "ai-router": { extends: "claude", env: { ANTHROPIC_BASE_URL: "http://old:20128" }, models: [] } };
    await t.mod.checkAutoSync(t.api);
    assert.equal(t.box.patches.length, 1, "an entry pointing elsewhere is corrected");
    assert.equal(t.box.providers["ai-router"].env.ANTHROPIC_BASE_URL, LIVE);
    const removed = await t.mod.handleAiProvider({ enabled: false }, { paseo: t.api });
    assert.equal(removed.ok, true);
    t.box.providers = {};
    await t.mod.checkAutoSync(t.api);
    t.restore();
    assert.equal(t.box.patches.length, 2, "a provider removed in the panel is not put back");
    assert.equal(t.mod.syncReason({ removed: false, present: false, changed: ["ai-router"] }), "provider missing");
    assert.equal(t.mod.syncReason({ removed: false, present: true, changed: ["ai-router"] }), "ai-router out of date");
    assert.equal(t.mod.syncReason({ removed: true, present: false, changed: ["ai-router"] }), null);
    passed += 1;
  }
  {
    // At plugin load there is no Paseo handle: the entry goes into config.json and `paseo daemon reload` makes it live.
    const t = await fresh("load-time-file", full);
    const bin = mkdtempSync(join(tmpdir(), "ai-router-bin-"));
    const calls = join(bin, "calls.txt");
    writeFileSync(join(bin, "paseo"), `#!/bin/sh\necho "$@" >> "${calls}"\n`, { mode: 0o755 });
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    const configPath = join(t.dir, "config.json");
    const userEntry = { extends: "acp", label: "Gemini", command: ["gemini", "--acp"], enabled: true };
    writeFileSync(configPath, JSON.stringify({ version: 1, daemon: { listen: "127.0.0.1:6767" }, agents: { providers: { gemini: userEntry, copilot: { enabled: false } } } }, null, 2), { mode: 0o600 });
    await t.mod.checkAutoSync(null);
    const written = JSON.parse(readFileSync(configPath, "utf8"));
    assert.deepEqual(written.agents.providers.gemini, userEntry, "a user-made entry is left exactly as it was");
    assert.deepEqual(written.agents.providers.copilot, { enabled: false });
    assert.deepEqual(written.daemon, { listen: "127.0.0.1:6767" });
    assert.deepEqual(written.agents.providers["ai-router"].models.map((m) => m.id), ["cc/claude-opus-5-5", "cc/claude-sonnet-5", "cx/gpt-5.6-sol"]);
    assert.equal(readFileSync(configPath, "utf8").includes(KEY), false, "the key never lands in config.json");
    assert.equal(statSync(configPath).mode & 0o777, 0o600, "the file keeps its mode");
    assert.equal(readFileSync(calls, "utf8").trim(), `daemon reload --home ${t.dir} --json`);
    await t.mod.checkAutoSync(null);
    assert.equal(readFileSync(calls, "utf8").trim().split("\n").length, 1, "nothing changed, so no second write or reload");
    writeFileSync(configPath, "{ not json");
    await t.mod.checkAutoSync(null);
    assert.equal(readFileSync(configPath, "utf8"), "{ not json", "a file it cannot read is never rewritten");
    process.env.PATH = path;
    t.restore();
    const status = await t.mod.handleStatus({}, { paseo: t.api });
    assert.equal(status.aiProvider.via, "config-file");
    assert.deepEqual(t.logs.filter((line) => /synced/.test(line)), ["[ai-router] synced 3 models (Claude 2 · Codex 1) at load: written to config.json and reloaded"]);
    rmSync(bin, { recursive: true, force: true });
    passed += 1;
  }

  const noSecrets = (payload) => {
    for (const secret of [KEY, TOKEN, MANAGE]) assert.equal(JSON.stringify(payload).includes(secret), false, "no secret reaches the client");
  };
  {
    // Basic tier: endpoint and key only. Routing, models and the key's own spend; nothing about other keys.
    const t = await fresh("tier-basic", { router: "omniroute", endpoint: LIVE, apiKey: KEY });
    t.restore();
    const status = await t.mod.handleStatus({}, { paseo: t.api });
    t.mod.StatusSchema.parse(status);
    assert.equal(status.tier, "basic");
    const mine = await t.mod.handleAccess({ refresh: true });
    t.mod.AccessSchema.parse(mine);
    assert.deepEqual([mine.state, mine.keyName, mine.spend.limitUsd, mine.tokens], ["ok", "daemon-a", 50, 1234567]);
    assert.equal((await t.mod.handleAccounts({ refresh: true })).state, "no-token", "fleet accounts need a read token");
    assert.equal((await t.mod.handleUsage({ refresh: true })).state, "no-token");
    const tunnelsBasic = await t.mod.handleTunnels({ refresh: true });
    t.mod.TunnelsSchema.parse(tunnelsBasic);
    assert.equal(tunnelsBasic.state, "no-manage-key");
    const writesBefore = writes.length;
    for (const answer of [await t.mod.handleAccountAction({ action: "test", id: "x", name: "Claude #1" }), await t.mod.handleAccountsCheckAll(), await t.mod.handleCompressionApply(), await t.mod.handleTunnelSet({ id: "cloudflared", on: true }), await t.mod.handleAccountReset({ kind: "credit", provider: "codex", id: "codex-1", name: "Codex #1", confirm: true }), await t.mod.handleAccountReset({ kind: "cooldown", provider: "claude", id: "x", name: "Claude #1", confirm: true })]) {
      assert.deepEqual(answer, { ok: false, message: "Needs a manage key (Connection → Manage key)." }, "admin actions refuse without a manage key");
    }
    assert.equal(writes.length, writesBefore, "and nothing reached the router");
    noSecrets([status, mine]);
    passed += 1;
  }
  {
    // Admin tier: a manage key alone also reads, and unlocks the actions, tunnels and compression.
    const t = await fresh("tier-admin", { router: "omniroute", endpoint: LIVE, apiKey: KEY, manageKey: MANAGE });
    t.restore();
    const accountsAdmin = await t.mod.handleAccounts({ refresh: true });
    t.mod.AccountsSchema.parse(accountsAdmin);
    assert.equal(accountsAdmin.canAct, true);
    const withHealth = accountsAdmin.accounts.find((a) => a.id === fixtures["/api/providers"].body.connections[0].id);
    assert.deepEqual(withHealth.health, { state: "healthy", successRatePct: 100, requests: 10, issueCount: 0, lastErrorAt: null, failingModels: [] });
    assert.deepEqual(await t.mod.handleAccountAction({ action: "test", id: accountsAdmin.accounts[0].id, name: "Claude #1" }), { ok: true, message: "Claude #1 answered in 812 ms." });
    assert.match((await t.mod.handleAccountAction({ action: "refresh", id: "codex-1", name: "Codex #1" })).message, /^Codex #1: Rotating-refresh provider/);
    assert.deepEqual(await t.mod.handleAccountsCheckAll(), { ok: false, message: "1 of 2 accounts answered. Failed: so…@example.com (401 token expired)." });
    // Resets: only what the autopilot offers, sent back with its own hash, and only after the panel asked (confirm).
    const claude1 = accountsAdmin.accounts.find((a) => a.id === CLAUDE_1);
    assert.deepEqual(claude1.resets, [{ kind: "cooldown", model: null }]);
    assert.deepEqual(accountsAdmin.router.paused.map((p) => [p.provider, p.canResume]), [], "no breaker is open in this capture");
    assert.throws(() => t.mod.accountReset.input.parse({ kind: "cooldown", provider: "claude", id: CLAUDE_1, name: "Claude #1" }), /confirm|true/i, "the RPC refuses without confirm: true");
    assert.throws(() => t.mod.accountReset.input.parse({ kind: "cooldown", provider: "claude", id: CLAUDE_1, name: "Claude #1", confirm: false }));
    let w = writes.length;
    assert.deepEqual(await t.mod.handleAccountReset({ kind: "cooldown", provider: "claude", id: CLAUDE_1, name: "Claude #1" }), { ok: false, message: "Not reset: the panel asks first." }, "the handler checks too");
    assert.equal(writes.length, w);
    assert.deepEqual(await t.mod.handleAccountReset({ kind: "cooldown", provider: "claude", id: CLAUDE_1, name: "Claude #1", confirm: true }), { ok: true, message: "Claude #1 is back in rotation." });
    assert.deepEqual(writes.slice(w), [{ method: "POST", url: "/api/providers/health-autopilot/actions", body: { type: "clear_connection_cooldown", target: { provider: "claude", connectionId: CLAUDE_1 }, preconditionsHash: "hash-cooldown-1", confirm: true } }]);
    assert.deepEqual(await t.mod.handleAccountReset({ kind: "breaker", provider: "claude", name: "Claude", confirm: true }), { ok: true, message: "Claude resumed: OmniRoute sends its requests again." });
    assert.deepEqual(writes.at(-1).body, { type: "clear_provider_breaker", target: { provider: "claude" }, preconditionsHash: "hash-breaker", confirm: true });
    w = writes.length;
    assert.deepEqual(await t.mod.handleAccountReset({ kind: "error", provider: "claude", id: CLAUDE_1, name: "Claude #1", confirm: true }), { ok: false, message: "Claude #1 no longer needs this; OmniRoute has nothing to reset." });
    assert.equal(writes.length, w, "nothing is sent when OmniRoute doesn't offer it");
    assert.deepEqual(await t.mod.handleAccountReset({ kind: "codex-cooldown", provider: "codex", id: "codex-1", name: "Codex #1", confirm: true }), { ok: true, message: "Codex #1 is back in rotation." });
    assert.deepEqual(writes.at(-1), { method: "POST", url: "/api/providers/codex-cooldown", body: { connectionId: "codex-1" } });
    assert.deepEqual(await t.mod.handleAccountReset({ kind: "credit", provider: "codex", id: "codex-1", name: "Codex #1", confirm: true }), { ok: true, message: "Codex #1: limit reset with a reset credit." });
    const credit = writes.at(-1);
    assert.equal(credit.url, "/api/usage/codex-reset-credit");
    assert.deepEqual(Object.keys(credit.body).sort(), ["connectionId", "idempotencyKey"]);
    assert.match(credit.body.idempotencyKey, /^[0-9a-f-]{36}$/, "a fresh idempotency key per press");
    await t.mod.handleAccountReset({ kind: "credit", provider: "codex", id: "codex-1", name: "Codex #1", confirm: true });
    assert.notEqual(writes.at(-1).body.idempotencyKey, credit.body.idempotencyKey);
    assert.deepEqual(await t.mod.handleAccountReset({ kind: "credit", provider: "codex", id: "codex-2", name: "Codex #2", confirm: true }), { ok: false, message: "Codex #2: nothing to reset, no limit is used up right now." });
    w = writes.length;
    assert.deepEqual(await t.mod.handleAccountReset({ kind: "credit", provider: "claude", id: CLAUDE_1, name: "Claude #1", confirm: true }), { ok: false, message: "Claude #1: this provider has no reset credits." });
    assert.equal(writes.length, w, "no credit route for a provider OmniRoute can't redeem for");
    const tunnelsAdmin = await t.mod.handleTunnels({ refresh: true });
    t.mod.TunnelsSchema.parse(tunnelsAdmin);
    assert.deepEqual(tunnelsAdmin.tunnels.map((x) => [x.id, x.installed, x.running]), [["cloudflared", true, false], ["ngrok", false, false], ["tailscale", true, false]]);
    assert.deepEqual(await t.mod.handleTunnelSet({ id: "cloudflared", on: true }), { ok: true, message: "Cloudflare tunnel started: https://quiet-river-demo.trycloudflare.com." });
    await t.mod.handleTunnels({ refresh: true });
    const status = await t.mod.handleStatus({}, { paseo: t.api });
    assert.equal(status.tier, "admin");
    assert.deepEqual(status.connection.tunnel, { label: "Cloudflare tunnel", dashboardUrl: "https://quiet-river-demo.trycloudflare.com/dashboard" }, "Open dashboard uses the running tunnel");
    const comp = await t.mod.handleCompression({ refresh: true });
    t.mod.CompressionSchema.parse(comp);
    assert.deepEqual([comp.mode, comp.engines, comp.recommended, comp.canEdit], ["off", [], false, true]);
    writes.length = 0;
    assert.deepEqual(await t.mod.handleCompressionApply(), { ok: true, message: "Compression set to Lite only, with Codex models (cx/*) excluded." });
    assert.deepEqual(writes, [{ method: "PUT", url: "/api/settings/compression", body: { enabled: true, engines: { lite: { enabled: true }, caveman: { enabled: false, level: "full" } }, exclusions: ["cx/*", "codex/*"] } }], "never more than asked: Lite on, the rest off, Codex excluded");
    noSecrets([status, accountsAdmin, tunnelsAdmin, comp]);
    tunnelStatus.cloudflared = { installed: true, running: false, publicUrl: null, phase: "stopped", lastError: null };
    passed += 1;
  }
  {
    // The router goes away: status still answers at once, tabs show their last good answer marked stale.
    const t = await fresh("router-down", full);
    t.restore();
    assert.equal((await t.mod.handleAccounts({ refresh: true })).state, "ok");
    const upStatus = await t.mod.handleStatus({ refresh: true }, { paseo: t.api });
    assert.equal(upStatus.health.up, true);
    routerDown = true;
    const started = Date.now();
    let down = await t.mod.handleStatus({ refresh: true }, { paseo: t.api });
    t.mod.StatusSchema.parse(down);
    assert.ok(Date.now() - started < 2_500, "status answers within the panel's budget");
    // A check that outlasts the budget comes back as the last answer, marked `checking`; the next poll has the result.
    for (let i = 0; down.checking && i < 20; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      down = await t.mod.handleStatus({ refresh: true }, { paseo: t.api }); // joins the check already running
    }
    assert.equal(down.checking, false);
    assert.equal(down.health?.up ?? false, false);
    assert.equal(down.lastSeenAt, upStatus.health.checkedAt, "last seen is when it last answered");
    const quick = Date.now();
    const stale = await t.mod.handleAccounts({ refresh: true });
    assert.ok(Date.now() - quick < 500, "a tab does not wait on a router known to be down");
    t.mod.AccountsSchema.parse(stale);
    assert.equal(stale.state, "ok");
    assert.match(stale.stale.reason, /^Accounts: the router is not answering/);
    assert.equal(stale.checkedAt, (await t.mod.handleAccounts({})).checkedAt, "it is the earlier answer, with its own time");
    const usageDown = await t.mod.handleUsage({ refresh: true });
    assert.equal(usageDown.state, "error", "no earlier answer: an error, not a spinner");
    assert.equal((await t.mod.handleAccess({ refresh: true })).state, "error");
    assert.equal((await t.mod.handleCompression({ refresh: true })).state, "error");
    routerDown = false;
    passed += 1;
  }
  {
    // A router that accepts the connection and never answers: the panel still opens within the budget.
    const hang = createServer(() => {});
    await new Promise((resolve) => hang.listen(0, "127.0.0.1", resolve));
    const HANG = `http://127.0.0.1:${hang.address().port}`;
    const t = await fresh("router-hangs", { router: "omniroute", endpoint: HANG, apiKey: KEY, token: TOKEN });
    t.restore();
    const started = Date.now();
    const slow = await t.mod.handleStatus({}, { paseo: t.api });
    assert.ok(Date.now() - started < 2_500, `status took ${Date.now() - started} ms`);
    assert.deepEqual([slow.checking, slow.health], [true, null], "still checking, and says so");
    await new Promise((resolve) => setTimeout(resolve, 4_500));
    const settled = await t.mod.handleStatus({}, { paseo: t.api });
    assert.equal(settled.health.up, false);
    assert.match(settled.health.error, /no answer from .* within 4s/);
    const quick = Date.now();
    assert.equal((await t.mod.handleSettings({ refresh: true })).state, "error");
    assert.ok(Date.now() - quick < 500, "the Settings tab answers at once once the router is known to be down");
    await new Promise((resolve) => hang.close(resolve));
    hang.closeAllConnections?.();
    passed += 1;
  }
  {
    // A broken connection.json: nothing crashes, the problem is named, and Test & save fixes it.
    const t = await fresh("misconfigured", { router: "omniroute", endpoint: "not a url", apiKey: KEY });
    t.restore();
    const status = await t.mod.handleStatus({}, { paseo: t.api });
    t.mod.StatusSchema.parse(status);
    assert.deepEqual([status.problem, status.tier, status.health], ["the saved endpoint in connection.json is not a usable http(s) URL", "none", null]);
    assert.equal((await t.mod.handleAccounts({ refresh: true })).message, "Set the endpoint URL first.");
    assert.match((await t.mod.handleAccess({ refresh: true })).message, /Set the endpoint URL and API key first/);
    const fixed = await t.mod.handleConnectionTest({ endpoint: LIVE, apiKey: KEY }, { paseo: t.api });
    assert.equal(fixed.saved, true);
    assert.equal((await t.mod.handleStatus({}, { paseo: t.api })).problem, null);
    passed += 1;
  }
  {
    // The Providers tab: every provider, and Tidy up only switches off Paseo's own that cannot run.
    const t = await fresh("providers", full);
    t.restore();
    const entries = [
      { provider: "claude", status: "ready", enabled: true, source: "builtin" },
      { provider: "codex", status: "unavailable", enabled: true, source: "builtin", error: "not logged in" },
      { provider: "copilot", status: "loading", enabled: true, source: "builtin" },
      { provider: "opencode", status: "unavailable", enabled: true, source: "builtin" },
      { provider: "pi", status: "loading", enabled: false, source: "builtin" },
      { provider: "gemini", status: "unavailable", enabled: true, source: "custom", label: "Gemini" },
      { provider: "ai-router", status: "ready", enabled: true, source: "custom", label: "AI Router" },
    ];
    t.box.providers = { gemini: { extends: "acp", label: "Gemini", command: ["gemini"] }, pi: { enabled: false }, "ai-router": { extends: "claude", label: "AI Router" } };
    t.api.providers = { refresh: async () => ({}), snapshot: async () => ({ entries }), waitForReady: async () => ({ entries }) };
    const list = await t.mod.handleProvidersList({}, { paseo: t.api });
    t.mod.ProvidersSchema.parse(list);
    assert.equal(list.codexAccounts, fixtures["/api/providers"].body.connections.filter((c) => c.provider === "codex" && c.isActive !== false).length, "how many Codex accounts OmniRoute has, for the Codex row");
    assert.deepEqual(list.rows.map((r) => r.id), ["claude", "codex", "ai-router", "gemini", "copilot", "opencode", "pi"], "Paseo's two, then ours, then the rest by label");
    assert.deepEqual(list.rows.filter((r) => r.tidy).map((r) => [r.id, r.tidy]), [["copilot", "never finished loading"], ["opencode", "not installed on this daemon"]]);
    assert.deepEqual(list.rows.map((r) => [r.id, r.owner]).filter(([, owner]) => owner !== "paseo"), [["ai-router", "ai-router"], ["gemini", "user"]]);
    const before = t.box.patches.length;
    const tidied = await t.mod.handleProvidersTidy({ ids: ["copilot", "opencode", "claude", "gemini", "ai-router"] }, { paseo: t.api });
    assert.equal(tidied.ok, true);
    assert.match(tidied.message, /^Turned off GitHub Copilot, OpenCode\. .*Left alone: claude, gemini, ai-router\.$/);
    assert.deepEqual(t.box.patches.slice(before), [{ providers: { copilot: { enabled: false }, opencode: { enabled: false } } }], "only the two it would pick, whatever was asked");
    assert.deepEqual(await t.mod.handleProviderEnable({ id: "pi", enabled: true }, { paseo: t.api }), { ok: true, message: "Pi turned on." });
    assert.deepEqual(t.box.patches.at(-1), { providers: { pi: { enabled: true } } });
    t.api.providers.snapshot = () => Promise.reject(new Error("daemon busy"));
    const failed = await t.mod.handleProvidersList({}, { paseo: t.api });
    assert.equal(failed.state, "error");
    assert.match(failed.message, /daemon busy/);
    passed += 1;
  }
  {
    // Codex via OmniRoute: a Codex-derived provider with placeholders; the hook adds the real key at launch.
    const t = await fresh("codex-router", full);
    t.restore();
    const added = await t.mod.handleCodexRouter({ enabled: true }, { paseo: t.api });
    assert.match(added.message, /^Added "Codex via OmniRoute" with 1 model/);
    const entry = t.box.providers["codex-ai-router"];
    assert.deepEqual([entry.extends, entry.env, entry.models.map((m) => m.id)], ["codex", { OPENAI_BASE_URL: `${LIVE}/v1`, OPENAI_API_KEY: "set-at-launch-by-ai-router" }, ["cx/gpt-5.6-sol"]]);
    assert.equal(JSON.stringify(t.box.patches).includes(KEY), false, "the key never lands in Paseo's config");
    let hook;
    t.mod.registerRoutingHooks({ before: (name, handler) => { if (name === "agent.session_open") hook = handler; }, on() {} });
    const request = { agentId: "agent-2", workspaceId: null, provider: "codex-ai-router", cwd: "/tmp", reason: "create", purpose: "interactive", env: { KEEP: "1" } };
    const result = await hook({ request }, { paseo: t.api, signal: new AbortController().signal });
    assert.deepEqual(result.env, { KEEP: "1", OPENAI_API_KEY: KEY });
    t.box.providers["codex-ai-router"] = { ...entry, env: { ...entry.env, OPENAI_BASE_URL: "http://old:20128/v1" } };
    await assert.rejects(hook({ request }, { paseo: t.api, signal: new AbortController().signal }), /Codex via OmniRoute provider points at http:\/\/old:20128\/v1/);
    await t.mod.checkAutoSync(t.api);
    assert.equal(t.box.providers["codex-ai-router"].env.OPENAI_BASE_URL, `${LIVE}/v1`, "the auto-sync keeps it pointed at the router");
    const removed = await t.mod.handleCodexRouter({ enabled: false }, { paseo: t.api });
    assert.equal(removed.ok, true);
    assert.deepEqual(t.box.patches.at(-1), { removeProviders: ["codex-ai-router"] });
    passed += 1;
  }

  {
    // Built-in Codex re-routed: Paseo's launch command for Codex carries OmniRoute; the key only ever comes at launch.
    const t = await fresh("codex-reroute", full);
    t.restore();
    t.box.providers.codex = { enabled: true, order: 2 };
    const on = await t.mod.handleCodexReroute({ enabled: true }, { paseo: t.api });
    assert.deepEqual(on, { ok: true, message: "Done: Codex now goes through the router, so new Codex chats use your team's accounts. Open chats switch when they restart." });
    const command = ["codex", "-c", "model_provider=ai-router", "-c", `model_providers.ai-router={name="AI Router",base_url="${LIVE}/v1",env_key="AI_ROUTER_API_KEY",wire_api="responses"}`];
    assert.deepEqual(t.box.patches.at(-1), { providers: { codex: { command } } }, "only the command; enabled and order stay");
    assert.deepEqual(t.box.providers.codex, { enabled: true, order: 2, command });
    assert.equal(JSON.stringify(t.box.patches).includes(KEY), false, "the key never lands in Paseo's config");
    const status = await t.mod.handleStatus({}, { paseo: t.api });
    t.mod.StatusSchema.parse(status);
    assert.deepEqual(status.codexReroute, { state: "on", baseUrl: `${LIVE}/v1`, current: true });
    let hook;
    t.mod.registerRoutingHooks({ before: (name, handler) => { if (name === "agent.session_open") hook = handler; }, on() {} });
    const request = { agentId: "agent-5", workspaceId: null, provider: "codex", cwd: "/tmp", reason: "create", purpose: "interactive", env: { KEEP: "1" } };
    const opened = await hook({ request }, { paseo: t.api, signal: new AbortController().signal });
    assert.deepEqual(opened.env, { KEEP: "1", AI_ROUTER_API_KEY: KEY }, "the key, under the name the command expects");
    // The router moved: the old address never gets the key, and the next sync points Codex at the new one.
    t.box.providers.codex = { ...t.box.providers.codex, command: command.map((part) => part.replace(`${LIVE}/v1`, "http://old:20128/v1")) };
    const stale = await hook({ request }, { paseo: t.api, signal: new AbortController().signal });
    assert.deepEqual(stale.env, { KEEP: "1" }, "no key for an address that isn't the saved endpoint");
    await t.mod.checkAutoSync(t.api);
    assert.deepEqual(t.box.providers.codex.command, command, "the auto-sync keeps it pointed at the router");
    // Back to its own sign-in: the command goes, the rest comes back as it was.
    const off = await t.mod.handleCodexReroute({ enabled: false }, { paseo: t.api });
    assert.equal(off.ok, true);
    assert.deepEqual(t.box.patches.slice(-2), [{ removeProviders: ["codex"] }, { providers: { codex: { enabled: true, order: 2 } } }]);
    assert.deepEqual(t.box.providers.codex, { enabled: true, order: 2 });
    const untouched = await hook({ request }, { paseo: t.api, signal: new AbortController().signal });
    assert.deepEqual(untouched.env, { KEEP: "1" }, "built-in Codex is left alone when not re-routed");
    // An entry with its own env: Paseo masks secrets on read, so switching off refuses rather than rewrite it.
    t.box.providers.codex = { enabled: true, env: { OPENAI_API_KEY: "secret" }, command };
    const before = t.box.patches.length;
    assert.match((await t.mod.handleCodexReroute({ enabled: false }, { paseo: t.api })).message, /won't rewrite it/);
    assert.equal(t.box.patches.length, before, "nothing written for an entry with env");
    // A person's own launch command: never touched either way.
    t.box.providers.codex = { command: ["/opt/bin/codex", "--profile", "work"] };
    const patches = t.box.patches.length;
    for (const enabled of [true, false]) assert.match((await t.mod.handleCodexReroute({ enabled }, { paseo: t.api })).message, /has its own launch command/);
    assert.equal(t.box.patches.length, patches, "nothing written");
    passed += 1;
  }
  {
    // 0.21.0: The real entry shape on the main server (additionalModels, enabled) is Paseo's own, not someone else's command.
    const t = await fresh("codex-real-shape", full);
    t.restore();
    t.box.providers.codex = { additionalModels: [], enabled: true };
    const on = await t.mod.handleCodexReroute({ enabled: true }, { paseo: t.api });
    assert.equal(on.ok, true, on.message);
    assert.deepEqual(t.box.providers.codex.additionalModels, [], "its own fields stay");
    assert.equal(t.box.providers.codex.enabled, true);
    assert.equal(t.box.providers.codex.command.length, 5, "the 5-part command, as on the main server");
    const status = await t.mod.handleStatus({}, { paseo: t.api });
    assert.equal(status.codexReroute.state, "on", "the main server's switched-on entry reads as on, never as someone else's");
    const off = await t.mod.handleCodexReroute({ enabled: false }, { paseo: t.api });
    assert.equal(off.ok, true, off.message);
    assert.match(off.message, /^Done: Codex now uses this computer's own sign-in/);
    assert.deepEqual(t.box.providers.codex, { additionalModels: [], enabled: true }, "back exactly as it was");
    passed += 1;
  }
  {
    // A slow router never makes the switch outlast Paseo's 30 s plugin call: it answers within ~4 s and says the check was skipped.
    const t = await fresh("codex-slow", full);
    t.restore();
    t.box.providers.codex = { additionalModels: [], enabled: true };
    modelsDelayMs = 8_000;
    const started = Date.now();
    const on = await t.mod.handleCodexReroute({ enabled: true }, { paseo: t.api });
    const took = Date.now() - started;
    modelsDelayMs = 0;
    assert.ok(took < 6_000, `answered in ${took} ms`);
    assert.equal(on.ok, true, on.message);
    assert.match(on.message, /slow to list its Codex accounts/);
    assert.ok(Array.isArray(t.box.providers.codex.command), "switched anyway; the 5-minute sync checks again");
    // A slow provider refresh in Paseo doesn't hold the answer either.
    t.api.providers.refresh = () => new Promise((resolve) => setTimeout(resolve, 10_000));
    const startedOff = Date.now();
    const off = await t.mod.handleCodexReroute({ enabled: false }, { paseo: t.api });
    assert.equal(off.ok, true);
    assert.ok(Date.now() - startedOff < 5_000, "Paseo's refresh finishes in the background");
    passed += 1;
  }
  {
    // Failures say so plainly and change nothing.
    const t = await fresh("codex-failures", full);
    t.restore();
    t.box.providers.codex = { additionalModels: [], enabled: true };
    withoutCodex = true;
    const none = await t.mod.handleCodexReroute({ enabled: true }, { paseo: t.api });
    withoutCodex = false;
    assert.deepEqual(none, { ok: false, message: "Not switched: the router has no working Codex account, so Codex would have nothing to use. Codex keeps its own sign-in." });
    assert.equal(t.box.providers.codex.command, undefined, "nothing written");
    const u = await fresh("codex-down", full);
    u.restore();
    u.box.providers.codex = { enabled: true };
    routerDown = true;
    const down = await u.mod.handleCodexReroute({ enabled: true }, { paseo: u.api });
    routerDown = false;
    assert.equal(down.ok, false);
    assert.match(down.message, /^Not switched: the router's model list couldn't be read \(.+\)\. Codex keeps its own sign-in\.$/);
    assert.equal(u.box.providers.codex.command, undefined, "nothing written");
    const v = await fresh("codex-unconnected", { router: "omniroute", endpoint: null, apiKey: null, token: null });
    v.restore();
    assert.match((await v.mod.handleCodexReroute({ enabled: true }, { paseo: v.api })).message, /^Connect a router first: /);
    passed += 1;
  }
  {
    // Switched away because of a router problem: remembered (no secrets) until switched back.
    const t = await fresh("switched-away", full);
    t.restore();
    t.box.providers.codex = { enabled: true, command: ["codex", "-c", "model_provider=ai-router", "-c", `model_providers.ai-router={name="AI Router",base_url="${LIVE}/v1",env_key="AI_ROUTER_API_KEY",wire_api="responses"}`] };
    assert.equal((await t.mod.handleCodexReroute({ enabled: false, fallback: true }, { paseo: t.api })).ok, true);
    await t.mod.handleSwitchedAway({ app: "claude", away: true });
    let status = await t.mod.handleStatus({}, { paseo: t.api });
    t.mod.StatusSchema.parse(status);
    assert.deepEqual(status.switchedAway, { claude: true, codex: true });
    assert.equal((await t.mod.handleCodexReroute({ enabled: true }, { paseo: t.api })).ok, true);
    await t.mod.handleSwitchedAway({ app: "claude", away: false });
    status = await t.mod.handleStatus({}, { paseo: t.api });
    assert.deepEqual(status.switchedAway, { claude: false, codex: false }, "switching back clears it");
    assert.equal(existsSync(join(t.dir, "plugin-settings", "ai-router", "switched-away.json")), false, "and leaves no file behind");
    // A plain switch-off (not because of trouble) doesn't offer "Switch back".
    assert.equal((await t.mod.handleCodexReroute({ enabled: false }, { paseo: t.api })).ok, true);
    assert.equal((await t.mod.handleStatus({}, { paseo: t.api })).switchedAway.codex, false);
    passed += 1;
  }
  {
    // This computer's own sign-in, read from the files only (presence and expiry, never the secret), and its host name.
    const claudeDir = mkdtempSync(join(tmpdir(), "ai-router-claude-"));
    const codexDir = mkdtempSync(join(tmpdir(), "ai-router-codex-"));
    const saved = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN };
    Object.assign(process.env, { CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: codexDir });
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    const CLAUDE_SECRET = "sk-ant-oat-secret-claude";
    const CODEX_SECRET = "codex-refresh-secret";
    writeFileSync(join(claudeDir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: CLAUDE_SECRET, refreshToken: CLAUDE_SECRET, expiresAt: 0, refreshTokenExpiresAt: Date.now() - 3_600_000 } }));
    writeFileSync(join(codexDir, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: { id_token: "x", access_token: "y", refresh_token: CODEX_SECRET, account_id: "a" } }));
    const t = await fresh("own-sign-in", full);
    t.restore();
    const status = await t.mod.handleStatus({}, { paseo: t.api });
    t.mod.StatusSchema.parse(status);
    for (const [name, value] of Object.entries(saved)) value === undefined ? delete process.env[name] : (process.env[name] = value);
    if (process.platform !== "darwin") assert.equal(status.ownSignIn.claude.state, "expired", "a lapsed refresh token (as on the main server) is expired");
    assert.equal(status.ownSignIn.codex.state, "ok", "a ChatGPT login Codex can renew");
    assert.equal(JSON.stringify(status).includes(CLAUDE_SECRET) || JSON.stringify(status).includes(CODEX_SECRET), false, "no sign-in secret reaches the panel");
    assert.equal(typeof status.computer.name, "string");
    assert.equal(status.computer.mac, process.platform === "darwin");
    passed += 1;
  }
  {
    // The Models tab's check: when it last compared, OmniRoute's raw count, and drift against Paseo.
    const t = await fresh("model-check", full);
    t.restore();
    await t.mod.checkAutoSync(t.api);
    const first = await t.mod.handleStatus({}, { paseo: t.api });
    t.mod.StatusSchema.parse(first);
    const check = first.aiProvider.check;
    assert.equal(check.ok, true);
    assert.equal(check.kept, first.aiProvider.modelCount, "the filter's list is what Paseo lists");
    assert.ok(check.upstream > check.kept, `OmniRoute's raw list (${check.upstream}) is longer than what is kept (${check.kept})`);
    assert.deepEqual([check.missing, check.extra], [[], []], "in step after a sync");
    const [gone, ...rest] = t.box.providers["ai-router"].models;
    t.box.providers["ai-router"] = { ...t.box.providers["ai-router"], models: [...rest, { id: "cc/retired", label: "Claude · Retired" }] };
    const drifted = (await t.mod.handleStatus({}, { paseo: t.api })).aiProvider.check;
    assert.deepEqual([drifted.missing, drifted.extra], [[gone.id], ["cc/retired"]], "a kept model Paseo lacks, and one OmniRoute no longer offers");
    passed += 1;
  }
  {
    // Agent apps: a fake npm-installed Codex on PATH, a fake registry, and an update that really runs.
    const t = await fresh("clis", full);
    t.restore();
    const root = mkdtempSync(join(tmpdir(), "ai-router-clis-"));
    const prefix = join(root, "npm-global");
    const pkg = join(prefix, "lib", "node_modules", "@openai", "codex", "bin");
    mkdirSync(pkg, { recursive: true });
    mkdirSync(join(prefix, "bin"), { recursive: true });
    const versionFile = join(root, "codex-version");
    writeFileSync(versionFile, "0.156.1");
    writeFileSync(join(pkg, "codex.js"), `#!/bin/sh\necho "codex-cli $(/bin/cat ${versionFile})"\n`, { mode: 0o755 });
    symlinkSync(join(pkg, "codex.js"), join(prefix, "bin", "codex"));
    const tools = join(root, "tools");
    mkdirSync(tools);
    writeFileSync(join(tools, "npm"), `#!/bin/sh\necho "npm $*"\necho 0.160.0 > ${versionFile}\necho "changed 1 package in 1s"\n`, { mode: 0o755 });
    const registry = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ version: req.url.includes("codex") ? "0.160.0" : "2.1.289" }));
    });
    await new Promise((resolve) => registry.listen(0, "127.0.0.1", resolve));
    const path = process.env.PATH;
    process.env.PATH = `${join(prefix, "bin")}:${tools}`;
    process.env.npm_config_registry = `http://127.0.0.1:${registry.address().port}/`;
    try {
      const listed = await t.mod.handleClis({ refresh: true });
      t.mod.ClisSchema.parse(listed);
      const codex = listed.tools.find((tool) => tool.id === "codex");
      assert.deepEqual([codex.installed, codex.latest, codex.state, codex.method, codex.canUpdate], ["0.156.1", "0.160.0", "behind", `npm, in ${realpathSync(prefix)}`, true]);
      assert.equal(codex.command, `npm install -g @openai/codex@latest --prefix ${realpathSync(prefix)}`);
      const claude = listed.tools.find((tool) => tool.id === "claude");
      assert.deepEqual([claude.state, claude.canUpdate, claude.latest], ["missing", false, "2.1.289"], "not on PATH: no button");
      assert.deepEqual(await t.mod.handleCliUpdate({ id: "claude" }), { ok: false, message: "claude isn't on this daemon's PATH." });
      const started = await t.mod.handleCliUpdate({ id: "codex" });
      assert.deepEqual(started, { ok: true, message: "Updating Codex…" });
      let job;
      for (let i = 0; i < 100; i += 1) {
        job = (await t.mod.handleClis({})).job;
        if (job.state !== "running") break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(job.state, "done");
      assert.deepEqual([job.before, job.after], ["0.156.1", "0.160.0"]);
      assert.match(job.message, /^Codex updated: 0\.156\.1 → 0\.160\.0\. Running chats keep the old version until they restart\.$/);
      assert.ok(job.output.some((line) => line.startsWith("npm install -g @openai/codex@latest --prefix")), "the output is kept for the card");
      assert.equal((await t.mod.handleClis({})).tools.find((tool) => tool.id === "codex").state, "current", "the version is read again");
    } finally {
      process.env.PATH = path;
      delete process.env.npm_config_registry;
      registry.close();
      rmSync(root, { recursive: true, force: true });
    }
    passed += 1;
  }

  // ---------------------------------------------- combos as agent profiles
  withCombos = true;
  const routingDoc = (dir, values) => writeFileSync(join(dir, "plugin-settings", "ai-router", "routing.json"), JSON.stringify({ version: 1, values }));
  const userProfile = { id: "legacy_favorite:codex:gpt-5.6-sol", name: "gpt-5.6-sol", provider: "codex", model: "gpt-5.6-sol" };
  {
    // Through Paseo's API: one profile per combo, OmniRoute's words as notes, a person's profile untouched.
    const t = await fresh("profiles-api", full);
    t.box.profiles = [userProfile];
    await t.mod.checkAutoSync(t.api);
    assert.deepEqual(t.box.profiles.map((p) => p.id), ["legacy_favorite:codex:gpt-5.6-sol", "ai-router:auto", "ai-router:auto/coding", "ai-router:auto/fast", "ai-router:team-review"]);
    assert.equal(t.box.profiles[0], userProfile, "a person's profile is passed back exactly");
    const coding = t.box.profiles.find((p) => p.id === "ai-router:auto/coding");
    assert.deepEqual(coding, { id: "ai-router:auto/coding", name: "Auto · coding", icon: "code", color: "blue", provider: "ai-router", model: "auto/coding", notes: 'OmniRoute auto combo "auto/coding": Quality-first for code. Use it as the model on the AI Router provider; OmniRoute chooses the account and model per request.' });
    assert.match(t.box.profiles.at(-1).notes, /Opus 5\.5 first, GPT-6 Sol when Claude is busy\. 2 models, priority strategy\./);
    assert.deepEqual(t.box.providers["ai-router"].models.slice(0, 4).map((m) => m.id), ["auto", "auto/coding", "auto/fast", "team-review"], "combos also lead the model list");
    const listed = await t.mod.handleProfiles({}, { paseo: t.api });
    t.mod.ProfilesSchema.parse(listed);
    assert.deepEqual([listed.enabled, listed.profiles.length, listed.profiles[1].name], [true, 4, "Auto · coding"]);

    // Nothing changed: no write. A combo disappears: its profile goes; a person's tweak to ours stays.
    const patches = t.box.patches.length;
    await t.mod.checkAutoSync(t.api);
    assert.equal(t.box.patches.length, patches, "unchanged profiles are not rewritten");
    t.box.profiles = t.box.profiles.map((p) => (p.id === "ai-router:auto" ? { ...p, icon: "rocket", thinkingOptionId: "high" } : p));
    COMBO_ENTRIES.splice(2, 1); // auto/fast gone
    await new Promise((resolve) => setTimeout(resolve, 5));
    // The model list is cached for a few minutes; the switch's "apply" path is what a person uses, and it asks again.
    await t.mod.handleAiProvider({ enabled: true }, { paseo: t.api });
    assert.deepEqual(t.box.profiles.map((p) => p.id), ["legacy_favorite:codex:gpt-5.6-sol", "ai-router:auto", "ai-router:auto/coding", "ai-router:team-review"]);
    const auto = t.box.profiles.find((p) => p.id === "ai-router:auto");
    assert.deepEqual([auto.icon, auto.thinkingOptionId], ["rocket", "high"], "an icon or effort a person set on ours survives");

    // OmniRoute's combo list can't be read for a moment: keep models and profiles exactly as they are.
    const savedCustom = managed["/api/combos"];
    delete managed["/api/combos"];
    const idsBefore = t.box.profiles.map((p) => p.id);
    const modelsBefore = t.box.providers["ai-router"].models.map((m) => m.id);
    const missing = await t.mod.handleAiProvider({ enabled: true }, { paseo: t.api });
    managed["/api/combos"] = savedCustom;
    assert.deepEqual(t.box.profiles.map((p) => p.id), idsBefore, "a failed combo read leaves the profiles alone");
    assert.deepEqual(t.box.providers["ai-router"].models.map((m) => m.id), modelsBefore, "and the model list");
    assert.equal(missing.message, "Couldn't read OmniRoute's combo list (404 — /api/combos not found; is OmniRoute older than 3.8?); kept the current models and profiles. Will retry.", "the reason, with its HTTP status");
    // A console lock (basic auth) in front of OmniRoute answers 401 before OmniRoute sees the token: named as such.
    consoleLocked.add("/api/combos");
    const locked = await t.mod.handleAiProvider({ enabled: true }, { paseo: t.api });
    consoleLocked.clear();
    assert.equal(locked.ok, false);
    assert.match(locked.message, /^Couldn't read OmniRoute's combo list \(401 from a web server login \(basic auth\) in front of OmniRoute at 127\.0\.0\.1:\d+, not from OmniRoute: it doesn't let \/api\/combos through, so the token never reached the router\); kept the current models and profiles\. Will retry\.$/);
    assert.deepEqual(t.box.profiles.map((p) => p.id), idsBefore, "still nothing written");
    assert.equal(requested.includes("/api/combos/auto"), false, "the sync never asks for /api/combos/auto: it scores every pool on each call and can take minutes");

    // The switch off: ours go, the person's stays; back on: they return.
    routingDoc(t.dir, { routeAgents: false, comboProfiles: false });
    const off = await t.mod.handleProfiles({ apply: true }, { paseo: t.api });
    assert.deepEqual([off.enabled, off.profiles], [false, []]);
    assert.deepEqual(t.box.profiles, [userProfile]);
    routingDoc(t.dir, { routeAgents: false, comboProfiles: true });
    const on = await t.mod.handleProfiles({ apply: true }, { paseo: t.api });
    assert.equal(on.profiles.length, 3);

    // Removing the AI Router provider takes its profiles with it, and the timer does not bring them back.
    await t.mod.handleAiProvider({ enabled: false }, { paseo: t.api });
    assert.deepEqual(t.box.profiles, [userProfile]);
    await t.mod.checkAutoSync(t.api);
    assert.deepEqual(t.box.profiles, [userProfile]);
    t.restore();
    COMBO_ENTRIES.splice(2, 0, { id: "auto/fast", owned_by: "combo", root: "auto/fast" });
    passed += 1;
  }
  {
    // At plugin load, through config.json: profiles under daemon.agentProfiles, a person's kept byte for byte.
    const t = await fresh("profiles-file", full);
    const bin = mkdtempSync(join(tmpdir(), "ai-router-bin-"));
    const calls = join(bin, "calls.txt");
    writeFileSync(join(bin, "paseo"), `#!/bin/sh\necho "$@" >> "${calls}"\n`, { mode: 0o755 });
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    const configPath = join(t.dir, "config.json");
    writeFileSync(configPath, JSON.stringify({ version: 1, daemon: { listen: "127.0.0.1:6767", agentProfiles: [userProfile] }, agents: { providers: {} } }, null, 2), { mode: 0o600 });
    const before = readFileSync(configPath, "utf8");
    const userText = before.slice(before.indexOf("{", before.indexOf("agentProfiles")), before.indexOf("}", before.indexOf("agentProfiles")) + 1);
    await t.mod.checkAutoSync(null);
    const text = readFileSync(configPath, "utf8");
    const written = JSON.parse(text);
    assert.equal("agentProfiles" in written, false, "never top level");
    assert.deepEqual(written.daemon.agentProfiles.map((p) => p.id), ["legacy_favorite:codex:gpt-5.6-sol", "ai-router:auto", "ai-router:auto/coding", "ai-router:auto/fast", "ai-router:team-review"]);
    assert.ok(text.includes(userText), "the person's profile keeps its exact text");
    assert.equal(readFileSync(calls, "utf8").trim().split("\n").length, 1, "one write, one reload for providers and profiles together");
    process.env.PATH = path;
    t.restore();
    rmSync(bin, { recursive: true, force: true });
    passed += 1;
  }
  withCombos = false;

  // ---------------------------------------------------------------- activity
  {
    const t = await fresh("activity", full);
    routingDoc(t.dir, { routeAgents: true });
    t.api.agents = { list: async () => ({ entries: [{ agent: { id: "agent-1", title: "Fix the login bug", model: "cc/claude-sonnet-5", provider: "claude" } }, { agent: { id: "agent-2", title: "Review the parser", model: "cx/gpt-5.6-sol", provider: "codex-ai-router" } }] }) };
    await t.mod.handleCodexRouter({ enabled: true }, { paseo: t.api });
    let hook;
    t.mod.registerRoutingHooks({ before: (name, handler) => { if (name === "agent.session_open") hook = handler; }, on() {} });
    const launch = (agentId, provider) => hook({ request: { agentId, workspaceId: null, provider, cwd: "/tmp", reason: "create", purpose: "interactive", env: {} } }, { paseo: t.api, signal: new AbortController().signal });
    await launch("agent-1", "claude");
    const codex = await launch("agent-2", "codex-ai-router");
    assert.equal("ANTHROPIC_CUSTOM_HEADERS" in codex.env, false, "Codex sessions carry no header: Paseo builds their provider config");
    callLogBase = Date.now() + 1_000; // the requests come after the sessions opened
    callLogQueries.length = 0;

    const mine = await t.mod.handleActivity({}, { paseo: t.api });
    t.mod.ActivitySchema.parse(mine);
    assert.deepEqual(callLogQueries.at(-1), { limit: "26", excludeTests: "1", apiKey: "k1" }, "this daemon, by its key id, 25 and one more");
    assert.deepEqual(mine.sessions.map((s) => [s.agentId, s.agentTitle, s.kind, s.routed, s.tagged]), [["agent-2", "Review the parser", "codex", true, false], ["agent-1", "Fix the login bug", "claude", true, true]], "newest first, with Paseo's titles");
    const rows = mine.requests.rows;
    assert.deepEqual(rows.map((r) => r.id), ["log-5", "log-4", "log-2"]);
    assert.ok(rows.every((r) => r.thisDaemon && r.daemon === "daemon-a"));
    assert.deepEqual(rows[0].agent, { id: "agent-1", title: "Fix the login bug", match: "exact" }, "the session tag links it exactly");
    assert.deepEqual(rows[1].agent, { id: "agent-2", title: "Review the parser", match: "likely" }, "Codex: same daemon, same model, opened before");
    assert.equal(rows[2].agent, null, "no agent asked for that model");
    assert.deepEqual([rows[2].fallback, rows[2].requestedModel, rows[2].model, rows[2].providerId], [true, "cc/claude-opus-5-5", "glm-5.2", "glm"]);
    assert.deepEqual([rows[0].provider, rows[0].account, rows[0].latencyMs, rows[0].tokensIn, rows[0].tokensOut], ["Claude", "so…@example.com", 1840, 12000, 800]);
    assert.equal(mine.requests.hasMore, false);
    assert.equal(mine.requests.ownKey, "daemon-a");
    assert.equal("sessionTag" in rows[0], false, "the raw tag stays on the server");

    const errors = await t.mod.handleActivity({ scope: "all", errorsOnly: true }, { paseo: t.api });
    assert.deepEqual(callLogQueries.at(-1), { limit: "26", excludeTests: "1", status: "error" });
    assert.deepEqual(errors.requests.rows.map((r) => [r.id, r.ok, r.status, r.daemon, r.thisDaemon, r.error]), [["log-1", false, 429, "daemon-b", false, "[429] rate limited: try again in 30s"]]);
    assert.equal(errors.requests.rows[0].agent, null, "another daemon's request is never guessed at");
    const combo = (await t.mod.handleActivity({ scope: "all", provider: "codex", model: "auto" }, { paseo: t.api })).requests.rows;
    assert.deepEqual(callLogQueries.at(-1), { limit: "26", excludeTests: "1", model: "auto", provider: "codex" });
    assert.deepEqual(combo.map((r) => [r.id, r.combo, r.fallback]), [["log-3", "auto/coding", false]], "a combo pick is not a fallback");
    const page = await t.mod.handleActivity({ scope: "all", limit: 2 }, { paseo: t.api });
    assert.deepEqual([page.requests.rows.length, page.requests.hasMore, callLogQueries.at(-1).limit], [2, true, "3"]);

    const why = await t.mod.handleActivityDetail({ id: "log-2" });
    t.mod.RouteExplanationSchema.parse(why);
    assert.deepEqual([why.state, why.summary, why.provider, why.model, why.account], ["ok", "Direct request served by glm/glm-5.2 after claude answered 503.", "GLM", "glm-5.2", "te…@example.com"]);
    assert.deepEqual(why.fallbacks, [{ provider: "Claude", model: "claude-opus-5-5", status: 503, reason: "upstream unavailable", at: "2026-09-23T10:00:00.000Z" }]);
    assert.deepEqual(why.factors.map((f) => [f.name, f.value, f.status]), [["Direct routing", "Direct provider request", "neutral"], ["Recent health", "0.4", "negative"]]);
    const missing = await t.mod.handleActivityDetail({ id: "log-404" });
    assert.deepEqual([missing.state, missing.message], ["error", "Routing decision: 404 — /api/routing/decisions/log-404 not found; is OmniRoute older than 3.8?"]);
    for (const payload of [mine, errors, page, why]) {
      assert.equal(JSON.stringify(payload).includes(LEAK), false, "no prompt or response content reaches the panel");
      noSecrets(payload);
    }
    t.restore();
    passed += 1;
  }
  {
    // Without a read token: this daemon's own session log still shows; requests say what unlocks them.
    const t = await fresh("activity-basic", { router: "omniroute", endpoint: LIVE, apiKey: KEY });
    routingDoc(t.dir, { routeAgents: true });
    t.api.agents = { list: () => new Promise(() => {}) }; // Paseo never answers: titles are skipped, not waited on forever
    let hook;
    t.mod.registerRoutingHooks({ before: (name, handler) => { if (name === "agent.session_open") hook = handler; }, on() {} });
    await hook({ request: { agentId: "agent-3", workspaceId: null, provider: "claude", cwd: "/tmp", reason: "create", purpose: "interactive", env: {} } }, { paseo: t.api, signal: new AbortController().signal });
    const queries = callLogQueries.length;
    const basic = await t.mod.handleActivity({}, { paseo: t.api });
    t.mod.ActivitySchema.parse(basic);
    assert.deepEqual([basic.requests.state, basic.requests.message, basic.requests.rows], ["no-token", "Add a read token to see every request the router served.", []]);
    assert.equal(callLogQueries.length, queries, "nothing asked of OmniRoute without a read token");
    assert.deepEqual(basic.sessions.map((s) => [s.agentId, s.agentTitle, s.routed]), [["agent-3", null, true]]);
    t.restore();
    passed += 1;
  }

  // ---------------------------------------------------------- thinking levels
  {
    // OmniRoute's effort tiers where it lists them (cc/claude-opus-5-5), Paseo's own levels for the same model
    // otherwise (Sonnet, Codex): only low…max, never off, ultracode or ultra.
    const t = await fresh("thinking", full);
    t.restore();
    const opts = (ids) => ids.map((id) => ({ id, label: { xhigh: "Extra High" }[id] ?? id[0].toUpperCase() + id.slice(1) }));
    const asked = [];
    t.api.providers.listModels = async (provider) => {
      asked.push(provider);
      return provider === "claude"
        ? { provider, models: [{ id: "claude-opus-5-5", thinkingOptions: opts(["low", "medium", "high", "xhigh", "max", "ultracode"]), defaultThinkingOptionId: "medium" }, { id: "claude-sonnet-5", thinkingOptions: opts(["off", "low", "medium", "high", "xhigh", "max", "ultracode"]), defaultThinkingOptionId: "high" }] }
        : { provider, models: [{ id: "gpt-5.6-sol", thinkingOptions: opts(["low", "medium", "high", "xhigh", "max", "ultra"]), defaultThinkingOptionId: "xhigh" }] };
    };
    catalogue.data[0].capabilities = { effort_tiers: ["none", "low", "medium", "high", "xhigh", "max"], reasoning: true };
    const synced = await t.mod.handleAiProvider({ enabled: true }, { paseo: t.api });
    delete catalogue.data[0].capabilities;
    assert.equal(synced.ok, true, synced.message);
    const levels = Object.fromEntries(t.box.providers["ai-router"].models.map((m) => [m.id, m.thinkingOptions?.map((o) => `${o.id}${o.isDefault ? "*" : ""}`) ?? null]));
    assert.deepEqual(levels["cc/claude-opus-5-5"], ["low", "medium*", "high", "xhigh", "max"], "OmniRoute's tiers, Paseo's default");
    assert.deepEqual(levels["cc/claude-sonnet-5"], ["low", "medium", "high*", "xhigh", "max"], "no tiers: Paseo's own, without off and ultracode");
    assert.deepEqual(levels["cx/gpt-5.6-sol"], ["low", "medium", "high", "xhigh*", "max"], "Codex: Paseo's own, without ultra");
    assert.deepEqual(asked.sort(), ["claude", "codex"]);
    const saved = JSON.parse(readFileSync(join(t.dir, "plugin-settings", "ai-router", "native-thinking.json"), "utf8"));
    assert.deepEqual(saved["gpt-5.6-sol"].defaultId, "xhigh", "kept for the load-time sync");
    await t.mod.handleAiProvider({ enabled: true }, { paseo: t.api });
    assert.equal(asked.length, 2, "Paseo's lists are read at most every 10 minutes");
    // A host without listModels: the sync still works, with OmniRoute's tiers only.
    const u = await fresh("thinking-no-list", full);
    u.restore();
    const plain = await u.mod.handleAiProvider({ enabled: true }, { paseo: u.api });
    assert.equal(plain.ok, true, plain.message);
    passed += 1;
  }

  // ------------------------------------------------------------ chat alerts
  {
    // 0.18.0: the only chip AI Router puts on a chat is a router problem reaching it.
    const t = await fresh("alerts", full);
    routingDoc(t.dir, { routeAgents: true });
    t.restore();
    assert.deepEqual(await t.mod.handleAlerts(), { alerts: [] }, "nothing to warn about");
    // OmniRoute pauses Claude: the routed Claude chat (agent-1) is warned, nobody else.
    const calm = managed["/api/monitoring/health"];
    managed["/api/monitoring/health"] = { ...calm, providerBreakers: [{ provider: "claude", state: "OPEN" }] };
    const fresh1 = await fresh("alerts-paused", full);
    // A settings document saved before 0.18.0 still holds the old chip switch, off: it no longer hides warnings.
    routingDoc(fresh1.dir, { routeAgents: true, contextBadge: false });
    writeFileSync(join(fresh1.dir, "plugin-settings", "ai-router", "sessions.json"), JSON.stringify([
      { at: new Date().toISOString(), agentId: "agent-1", kind: "claude", provider: "claude", routed: true, reason: null, tagged: true },
      { at: new Date().toISOString(), agentId: "agent-x", kind: "codex", provider: "codex-ai-router", routed: true, reason: null, tagged: false },
    ]));
    fresh1.restore();
    const paused = t.mod.AlertsSchema.parse(await fresh1.mod.handleAlerts());
    managed["/api/monitoring/health"] = calm;
    assert.deepEqual(paused.alerts.map((a) => [a.agentId, a.text]), [["agent-1", "Claude paused"]]);
    noSecrets(paused);
    passed += 1;
  }
  {
    // 0.19.0: a router-error card asks whether its chat went through the router (the hook's log, latest open wins).
    const t = await fresh("chat-route", full);
    t.restore();
    writeFileSync(join(t.dir, "plugin-settings", "ai-router", "sessions.json"), JSON.stringify([
      { at: new Date().toISOString(), agentId: "agent-r", kind: "claude", provider: "claude", routed: false, reason: "routing off", tagged: false },
      { at: new Date().toISOString(), agentId: "agent-own", kind: "claude", provider: "claude", routed: false, reason: "routing off", tagged: false },
      { at: new Date().toISOString(), agentId: "agent-r", kind: "claude", provider: "claude", routed: true, reason: null, tagged: true },
    ]));
    t.mod.forgetSessionLog();
    const ask = (agentId) => t.mod.ChatRouteSchema.parse(t.mod.handleChatRoute({ agentId })).routed;
    assert.deepEqual([ask("agent-r"), ask("agent-own"), ask("agent-unknown")], [true, false, null]);
    passed += 1;
  }
  {
    // The router stops answering: every routed chat on this daemon is told, within the chips' 1.5 s budget.
    const t = await fresh("badge-down", { router: "omniroute", endpoint: DEAD, apiKey: KEY });
    t.restore();
    writeFileSync(join(t.dir, "plugin-settings", "ai-router", "sessions.json"), JSON.stringify([
      { at: new Date().toISOString(), agentId: "agent-r", kind: "provider", provider: "ai-router", routed: true, reason: null, tagged: true },
      { at: new Date().toISOString(), agentId: "agent-own", kind: "claude", provider: "claude", routed: false, reason: "down", tagged: false },
    ]));
    const started = Date.now();
    const down = await t.mod.handleAlerts();
    assert.ok(Date.now() - started < 2_500, `answered in ${Date.now() - started} ms`);
    assert.deepEqual(down.alerts.map((a) => [a.agentId, a.text]), [["agent-r", "Router down"]]);
    assert.match(down.alerts[0].detail, /connection refused/);
    passed += 1;
  }
  {
    // Paseo 0.11.0-beta.4+ says when a chat closes: its chip alerts go at once,
    // and come back when it opens again. Older daemons refuse the event name; archiving still cleans up.
    const t = await fresh("agent-closed", full);
    routingDoc(t.dir, { routeAgents: true });
    const handlers = {};
    const beta4 = { before: (name, handler) => { handlers[name] = handler; }, on: (name, handler) => { handlers[name] = handler; } };
    const known09 = new Set(["agent.turn_started", "agent.turn_ended", "agent.archived", "agent.created"]);
    const beta3 = { on(name) { if (!known09.has(name)) throw new Error(`Unknown lifecycle event: ${name}`); } };
    assert.deepEqual(t.mod.registerAgentCleanup(beta3), ["agent.archived"], "beta.3: no agent.closed, and nothing breaks");
    assert.deepEqual(t.mod.registerAgentCleanup({ on() {} }), ["agent.closed", "agent.archived"]);
    t.mod.registerRoutingHooks(beta4);
    assert.equal(typeof handlers["agent.closed"], "function");
    writeFileSync(join(t.dir, "plugin-settings", "ai-router", "sessions.json"), JSON.stringify([
      { at: new Date().toISOString(), agentId: "agent-c", kind: "provider", provider: "ai-router", routed: true, reason: null, tagged: true },
    ]));
    t.mod.forgetSessionLog();
    const calm = managed["/api/monitoring/health"];
    managed["/api/monitoring/health"] = { ...calm, providerBreakers: [{ provider: "claude", state: "OPEN" }] };
    try {
      assert.deepEqual((await t.mod.handleAlerts()).alerts.map((a) => a.agentId), ["agent-c"]);
      handlers["agent.closed"]({ agent: { id: "agent-c", workspaceId: null, parentAgentId: null, provider: "ai-router", cwd: "/tmp", title: null } }, { paseo: t.api });
      assert.deepEqual((await t.mod.handleAlerts()).alerts, [], "closed: no chip alert for it");
      await handlers["agent.session_open"]({ request: { agentId: "agent-c", workspaceId: null, provider: "ai-router", cwd: "/tmp", reason: "resume", purpose: "history", env: {} } }, { paseo: t.api, signal: new AbortController().signal });
      assert.deepEqual((await t.mod.handleAlerts()).alerts.map((a) => a.agentId), ["agent-c"], "opened again: its alerts are back");
      handlers["agent.archived"]?.({ agent: { id: "agent-c" }, archivedAt: new Date().toISOString() }, { paseo: t.api });
      assert.deepEqual((await t.mod.handleAlerts()).alerts, [], "archived: gone too");
      handlers["agent.closed"]({}, { paseo: t.api });
    } finally {
      managed["/api/monitoring/health"] = calm;
      t.restore();
    }
    passed += 1;
  }
  {
    // Recommended plugins already on this daemon, from its plugin sources.
    const t = await fresh("plugins", full);
    t.restore();
    assert.deepEqual((await t.mod.handleStatus({}, { paseo: t.api })).plugins, { installed: [] }, "no sources file: nothing installed");
    mkdirSync(join(t.dir, "plugins"), { recursive: true });
    writeFileSync(join(t.dir, "plugins", "sources.json"), JSON.stringify({ "paseo-mcp": { source: "git:x" }, "shared-browser": { source: "npm:y" }, activity: { source: "npm:w" }, "ai-router": { source: "git:z" } }));
    const status = t.mod.StatusSchema.parse(await t.mod.handleStatus({}, { paseo: t.api }));
    assert.deepEqual(status.plugins, { installed: ["paseo-mcp"] }, "only recommended ids, in the Tips order (shared-browser and activity are no longer ones)");
    passed += 1;
  }

  // ---------------------------------------------------------- public address
  {
    // A working public address: "HTTP OK" (the fake is plain http), and Open dashboard goes there.
    const port = new URL(LIVE).port;
    const t = await fresh("public-ok", { ...full, consoleUrl: `http://localhost:${port}/dashboard/` });
    t.restore();
    const status = await t.mod.handleStatus({ refresh: true }, { paseo: t.api });
    t.mod.StatusSchema.parse(status);
    assert.equal(status.connection.publicUrl, `http://localhost:${port}`, "stored without /dashboard");
    assert.deepEqual([status.connection.publicCheck.state, status.connection.publicCheck.label], ["ok", `HTTP OK · localhost:${port}`]);
    assert.match(status.connection.publicCheck.detail, /without HTTPS/);
    assert.equal(status.connection.dashboardUrl, `http://localhost:${port}/dashboard`);
    passed += 1;
  }
  {
    // A public address that does not answer: named, and the dashboard link stays on the private endpoint.
    const t = await fresh("public-dead", { ...full, consoleUrl: DEAD });
    t.restore();
    const status = await t.mod.handleStatus({ refresh: true }, { paseo: t.api });
    t.mod.StatusSchema.parse(status);
    assert.deepEqual([status.connection.publicUrl, status.connection.publicCheck.state, status.connection.publicCheck.label], [DEAD, "unreachable", "Unreachable"]);
    assert.equal(status.connection.dashboardUrl, `${LIVE}/dashboard`);
    passed += 1;
  }

  // ------------------------------------------------- Paseo 0.11's Usage page
  //
  // A 0.11 daemon offers registerUsageSource; 0.9.1 (the fleet) and 0.10 do
  // not. The schemas are the daemon's own checks, copied from Paseo
  // 0.11.0-beta.3: @getpaseo/protocol's UsageReportSchema (strict here, to
  // catch a misspelt field) and the usage registry's discover check.
  {
    for (const name of ["AI_ROUTER_URL", "AI_ROUTER_KEY", "AI_ROUTER_TOKEN", "AI_ROUTER_CONSOLE_URL"]) delete process.env[name];
    const { z } = await import(pathToFileURL(join(plugin, "node_modules", "zod", "index.js")).href);
    const Tone = z.enum(["default", "ok", "warning", "danger"]);
    const Window = z.object({ id: z.string(), label: z.string(), shortLabel: z.string().optional(), summary: z.boolean().optional(), usedPct: z.number().nullable().optional(), remainingPct: z.number().nullable().optional(), resetsAt: z.string().nullable().optional(), runsOutAt: z.string().nullable().optional(), shortfallPct: z.number().nullable().optional(), tone: Tone.optional() }).strict();
    const Detail = z.object({ id: z.string(), label: z.string(), value: z.string(), tone: Tone.optional() }).strict();
    const Problem = z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("expired"), expiresAt: z.iso.datetime(), refreshedBy: z.string().optional() }).strict(),
      z.object({ kind: z.literal("rejected"), status: z.number().int(), refreshedBy: z.string().optional() }).strict(),
      z.object({ kind: z.literal("no_quota"), detail: z.string() }).strict(),
    ]);
    const Report = z.discriminatedUnion("status", [
      z.object({ status: z.literal("available"), planLabel: z.string().optional(), windows: z.array(Window), details: z.array(Detail).optional() }).strict(),
      z.object({ status: z.literal("unavailable"), problem: Problem }).strict(),
      z.object({ status: z.literal("error"), error: z.string() }).strict(),
    ]);
    const Discovered = z.array(z.object({ key: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/), label: z.string().optional(), input: z.json() }));
    /** The daemon parses each card's input with the source's own schema before fetch. */
    const fetchCard = async (source, card) => Report.parse(await source.fetch(await source.input.parseAsync(card.input)));
    const fakeHost = (extra = {}) => {
      const calls = { handled: 0 };
      const host = { registerSettings: () => ({ read: async () => ({ status: "ready", revision: "r", values: {} }), subscribe: () => () => {} }), handle: () => { calls.handled += 1; }, before() {}, on() {}, ...extra };
      return { calls, host };
    };
    /** Runs the plugin's real server entry against a fake daemon and stops it again. */
    const contribute = (t, host) => {
      const stop = t.mod.contributeServer(host);
      assert.equal(typeof stop, "function");
      stop();
    };

    // Plugin code names only SDK entries Paseo 0.9.1 knows: it refuses to build a plugin that names any other, even in a type import.
    const OLD_HOST_SDK = new Set(["@getpaseo/plugin", "@getpaseo/plugin/server", "@getpaseo/plugin/server/provider", "@getpaseo/plugin/server/acp", "@getpaseo/plugin/client", "@getpaseo/plugin/client/ui", "@getpaseo/plugin/client/react-native"]);
    const sources = [];
    const walk = (dir) => readdirSync(dir, { withFileTypes: true }).forEach((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : /\.tsx?$/.test(entry.name) && sources.push(join(dir, entry.name))));
    for (const dir of ["client", "server", "shared"]) walk(join(plugin, dir));
    sources.push(join(plugin, "index.client.tsx"), join(plugin, "index.server.ts"));
    for (const file of sources) {
      for (const [, specifier] of readFileSync(file, "utf8").matchAll(/(?:from|import\()\s*"(@getpaseo\/[^"]+)"/g)) {
        assert.ok(OLD_HOST_SDK.has(specifier), `${file.slice(plugin.length + 1)} names ${specifier}, which Paseo 0.9.1 cannot build`);
      }
    }
    passed += 1;

    // A 0.9.1 daemon: no registerUsageSource. Everything else registers as before, and the panel is told.
    const old = await fresh("usage-old-host", full);
    const host09 = fakeHost();
    contribute(old, host09.host);
    const status09 = await old.mod.handleStatus({}, { paseo: old.api });
    old.restore();
    assert.equal(old.mod.usageSourceRegistered(), false);
    assert.ok(host09.calls.handled >= 25, `every RPC still registered (${host09.calls.handled})`);
    assert.equal(status09.nativeUsage, false, "the Accounts tab says nothing about a Usage page");
    passed += 1;

    // A 0.11 daemon: one source, which passes the daemon's own registration and icon checks.
    const t = await fresh("usage-new-host", full);
    const registered = [];
    contribute(t, fakeHost({ registerUsageSource(source) { registered.push(source); } }).host);
    const status11 = await t.mod.handleStatus({}, { paseo: t.api });
    assert.equal(registered.length, 1);
    const [source] = registered;
    assert.deepEqual([source.id, source.label, source.icon], ["ai-router", "AI Router", "assets/ai-router.svg"]);
    assert.match(source.id, /^[a-z][a-z0-9._-]*$/);
    assert.equal(typeof source.input.parseAsync, "function");
    const svg = readFileSync(join(plugin, source.icon), "utf8");
    assert.ok(statSync(join(plugin, source.icon)).size <= 64 * 1024 && /^\s*<svg(?:\s|>)/i.test(svg), "a small SVG document");
    assert.ok(!/<script(?:\s|>)|<foreignObject(?:\s|>)|<style(?:\s|>)|\son[a-z0-9_-]*\s*=|javascript\s*:|\s(?:href|xlink:href)\s*=/i.test(svg), "nothing the daemon's icon check refuses");
    assert.equal(status11.nativeUsage, true, "the Accounts tab points to Paseo's Usage page");

    // 0.22.0: every RPC reply's message is redacted on the way out, so a provider error that quotes a key never reaches the panel.
    {
      const home = process.env.PASEO_HOME;
      const r = await fresh("redact-replies", { ...full, manageKey: MANAGE });
      const handlers = {};
      contribute(r, fakeHost({ handle: (contract, fn) => { handlers[contract.name] = fn; } }).host);
      r.restore();
      const SYNTHETIC = "sk-synthetic-SyntheticServerKey0123456789abcdef";
      batchError = `401 invalid x-api-key ${SYNTHETIC} (Authorization: Bearer ${SYNTHETIC})`;
      const reply = await handlers["ai-router.accounts.check-all"]({}, { paseo: r.api });
      batchError = "401 token expired";
      await r.mod.checkAutoSync(r.api); // the call also started a background sync: let it finish here
      assert.equal(reply.ok, false);
      assert.ok(!reply.message.includes(SYNTHETIC) && !reply.message.includes("SyntheticServerKey"), `no key in the reply: ${reply.message}`);
      assert.match(reply.message, /^1 of 2 accounts answered\. Failed: .*401 invalid x-api-key \[hidden\] \(Authorization: Bearer \[hidden\]\)/);
      assert.equal(Object.keys(handlers).length >= 25, true, "every RPC still registered");
      process.env.PASEO_HOME = home; // the usage checks below read the first copy's connection
      passed += 1;
    }
    assert.equal(t.mod.usageSourceRegistered(), true);

    // Operator tier: a card per account, with quota windows from provider-limits, never a raw email or a key.
    const claudeId = fixtures["/api/providers"].body.connections.find((c) => c.provider === "claude").id;
    const withEmail = structuredClone(fixtures["/api/providers"].body);
    for (const connection of withEmail.connections) if (connection.provider === "claude") connection.name = connection.displayName = connection.email = "someone@example.com";
    managed["/api/providers"] = withEmail;
    managed["/api/usage/provider-limits"] = { caches: { [claudeId]: { quotas: { session: { displayName: "session (5h)", remainingPercentage: 64, resetAt: "2026-10-04T15:00:00Z" }, weekly: { displayName: "weekly (7d)", remainingPercentage: 8, resetAt: "2026-10-09T00:00:00Z" } } } } };
    const before = requested.length;
    const cards = Discovered.parse(await source.discover());
    const reports = await Promise.all(cards.map((card) => fetchCard(source, card)));
    t.restore();
    delete managed["/api/usage/provider-limits"];
    managed["/api/providers"] = fixtures["/api/providers"].body;
    assert.deepEqual(cards.map((card) => card.label), ["Claude #1", "Codex #1", "Codex #2"]);
    assert.equal(cards[0].key, createHash("sha256").update(`omniroute:${claudeId}`).digest("hex"), "the router's account id, hashed: the same card across restarts and key changes");
    assert.equal(requested.slice(before).filter((path) => path === "/api/providers").length, 1, "discover and every card share one accounts read");
    const [claude, codex] = reports;
    assert.deepEqual(claude, {
      status: "available",
      planLabel: "Claude #1",
      windows: [
        { id: "session-5h", label: "5-hour limit", shortLabel: "5h", usedPct: 36, remainingPct: 64, resetsAt: "2026-10-04T15:00:00.000Z", tone: "ok" },
        { id: "weekly-7d", label: "Weekly limit", shortLabel: "wk", usedPct: 92, remainingPct: 8, resetsAt: "2026-10-09T00:00:00.000Z", tone: "danger" },
      ],
      details: [{ id: "account", label: "Account", value: "so…@example.com" }, { id: "plan", label: "Signs in with", value: "Subscription" }],
    });
    assert.deepEqual(codex, { status: "unavailable", problem: { kind: "no_quota", detail: "OmniRoute has not reported this account's limits yet." } });
    for (const secret of ["someone@example.com", KEY, TOKEN]) assert.equal(JSON.stringify([cards, reports]).includes(secret), false, "no raw email or key reaches the Usage page");
    assert.deepEqual(await source.fetch({ account: "gone" }), { status: "error", error: "This account is no longer on OmniRoute." });

    // One account, mapped: problems, details, plan, Codex pool windows.
    const R = t.mod.accountReport;
    const acct = { id: "x", provider: "claude", shortName: "Claude #1", label: null, state: "healthy", problem: null, coolingUntil: null, quotas: [{ name: "session (5h)", remainingPct: 50, resetAt: null }], authType: "apikey", health: null, expiry: null };
    // The clock these reports read their times against (0.22.3): 2026-10-04, 14:00 UTC.
    const ctx = { router: "OmniRoute", paused: false, stale: null, now: Date.parse("2026-10-04T14:00:00Z") };
    const problem = (over, context = ctx) => Report.parse(R({ ...acct, ...over }, context)).problem;
    assert.deepEqual(problem({ state: "disabled" }), { kind: "no_quota", detail: "Turned off in OmniRoute, so the router does not use it." });
    assert.deepEqual(problem({ state: "attention", problem: "re-login required", expiry: { status: "expired", expiresAt: "2026-10-01T10:00:00Z", note: null } }), { kind: "expired", expiresAt: "2026-10-01T10:00:00.000Z" });
    assert.deepEqual(problem({ state: "attention", problem: "re-login required" }), { kind: "no_quota", detail: "Its sign-in has expired. Sign in to it again on OmniRoute's dashboard." });
    assert.deepEqual(problem({ state: "attention", problem: "banned by the provider: abuse" }), { kind: "no_quota", detail: "Banned by the provider: abuse." });
    assert.deepEqual(problem({ state: "attention", problem: "out of credits", quotas: [] }), { kind: "no_quota", detail: "Out of credits." });
    assert.deepEqual(problem({ quotas: [] }, { ...ctx, paused: true }), { kind: "no_quota", detail: "Paused for a moment by OmniRoute after errors; it tries again by itself." });
    const busy = Report.parse(R({ ...acct, coolingUntil: Date.parse("2026-10-04T14:02:00Z"), expiry: { status: "expiring_soon", expiresAt: "2026-10-06T00:00:00Z", note: null } }, { ...ctx, paused: true, stale: { reason: "connection refused", checkedAt: "2026-10-04T13:58:00.000Z" } }));
    assert.equal(busy.planLabel, "Claude #1", "the card's header names the account: AI Router · Claude #1");
    assert.deepEqual(busy.details, [
      { id: "plan", label: "Signs in with", value: "API key" },
      { id: "status", label: "Status", value: "Paused for a moment by OmniRoute after errors; it tries again by itself", tone: "danger" },
      { id: "sign-in", label: "Sign-in", value: "Expires Tue 6 Oct, 12:00 am UTC", tone: "warning" },
      { id: "stale", label: "Last read", value: "Sun 4 Oct, 1:58 pm UTC: OmniRoute is not answering now (connection refused)", tone: "warning" },
    ]);
    const health = { state: "degraded", successRatePct: 80, requests: 10, issueCount: 1, lastErrorAt: null, failingModels: ["claude-opus-5-5"] };
    assert.deepEqual(Report.parse(R({ ...acct, coolingUntil: Date.parse("2026-10-04T14:02:00Z"), authType: null, health }, ctx)), {
      status: "available",
      planLabel: "Claude #1",
      windows: [{ id: "session-5h", label: "5-hour limit", shortLabel: "5h", usedPct: 50, remainingPct: 50, resetsAt: null, tone: "ok" }],
      details: [
        { id: "status", label: "Status", value: "Cooling down until Sun 4 Oct, 2:02 pm UTC", tone: "warning" },
        { id: "health", label: "Last 24 hours", value: "degraded · 80% of 10 requests answered in 24 h · failing: claude-opus-5-5", tone: "warning" },
      ],
    });
    const pool = Report.parse(R({ ...acct, provider: "codex", authType: "oauth", quotas: [{ name: "5h", remainingPct: 25, resetAt: "not a date" }, { name: "7d", remainingPct: 100, resetAt: null }, { name: "spark 5h", remainingPct: 0, resetAt: null }, { name: "5H", remainingPct: 40, resetAt: null }] }, ctx));
    assert.deepEqual(pool.windows.map((w) => [w.id, w.label, w.shortLabel, w.usedPct, w.remainingPct, w.resetsAt, w.tone]), [
      ["5h", "5-hour limit", "5h", 75, 25, null, "warning"],
      ["7d", "Weekly limit", "wk", 0, 100, null, "ok"],
      ["spark-5h", "Spark · 5-hour limit", undefined, 100, 0, null, "danger"],
      ["5h-2", "5-hour limit", "5h", 60, 40, null, "ok"],
    ], "unique window ids; an unreadable reset time is left out");
    // 0.22.3: a Codex plan with only its weekly window, as either OmniRoute field reports it, is one "Weekly limit" card window,
    // the card's summary, with the same id both ways; the cooling time says its day.
    const weekOut = "2026-10-11T03:10:00Z";
    for (const quota of [{ name: "Weekly", remainingPct: 62, resetAt: weekOut, windowSeconds: 604800 }, { name: "weekly", remainingPct: 62, resetAt: weekOut, windowSeconds: 604800 }, { name: "session", remainingPct: 62, resetAt: weekOut, windowSeconds: 604800 }, { name: "Weekly", remainingPct: 62, resetAt: weekOut }]) {
      const weekly = Report.parse(R({ ...acct, provider: "codex", authType: "oauth", quotas: [quota], coolingUntil: Date.parse("2026-10-05T02:30:00Z") }, ctx));
      assert.deepEqual(weekly.windows, [{ id: "weekly-limit", label: "Weekly limit", shortLabel: "wk", summary: true, usedPct: 38, remainingPct: 62, resetsAt: "2026-10-11T03:10:00.000Z", tone: "ok" }], quota.name);
      assert.deepEqual(weekly.details.find((d) => d.id === "status"), { id: "status", label: "Status", value: "Cooling down until Mon 5 Oct, 2:30 am UTC", tone: "warning" });
    }
    const later = Report.parse(R({ ...acct, coolingUntil: Date.parse("2026-10-11T03:10:00Z") }, ctx));
    assert.equal(later.details.find((d) => d.id === "status").value, "Cooling down until Sun 11 Oct, 3:10 am UTC");

    // The SDK's helpers, copied: the same answers as @getpaseo/plugin 0.11.0-beta.3's server/usage.js.
    assert.deepEqual([undefined, null, 0, 69.9, 70, 90, 90.1].map((pct) => t.mod.toneFromUsedPct(pct)), ["default", "default", "ok", "ok", "warning", "warning", "danger"]);
    assert.deepEqual(t.mod.windowFromUsedPct({ id: "a", label: "A", utilizationPct: 120 }), { id: "a", label: "A", usedPct: 120, remainingPct: 0, resetsAt: null });
    assert.deepEqual(t.mod.windowFromUsedPct({ id: "a", label: "A", utilizationPct: undefined, summary: true, shortLabel: "", tone: "ok", resetsAt: "r" }), { id: "a", label: "A", usedPct: null, remainingPct: null, resetsAt: "r", shortLabel: "", summary: true, tone: "ok" });
    assert.equal(t.mod.hashAccountKey("account"), createHash("sha256").update("account").digest("hex"));
    assert.deepEqual(t.mod.unavailable({ kind: "no_quota", detail: "d" }), { status: "unavailable", problem: { kind: "no_quota", detail: "d" } });
    passed += 1;

    // Key only: one card that says how to see the accounts. Not connected: one card that says how to set up (0.20.0), none on a chat.
    const basic = await fresh("usage-basic", { router: "omniroute", endpoint: LIVE, apiKey: KEY });
    const b = [];
    contribute(basic, fakeHost({ registerUsageSource: (s) => b.push(s) }).host);
    const basicCards = Discovered.parse(await b[0].discover());
    const basicReport = await fetchCard(b[0], basicCards[0]);
    basic.restore();
    assert.deepEqual(basicCards, [{ key: "router", label: "OmniRoute", input: { account: null } }]);
    assert.deepEqual(basicReport, { status: "unavailable", problem: { kind: "no_quota", detail: basic.mod.READ_TOKEN_NEEDED } });
    assert.match(basic.mod.READ_TOKEN_NEEDED, /read-only access token in AI Router → Help → "How do I see accounts and usage\?"/);
    const none = await fresh("usage-none", {});
    rmSync(join(none.dir, "plugin-settings", "ai-router", "connection.json"));
    const n = [];
    contribute(none, fakeHost({ registerUsageSource: (s) => n.push(s) }).host);
    const noneCards = Discovered.parse(await n[0].discover());
    const noneReport = await n[0].fetch({ account: null });
    const noneChat = await n[0].discover({ kind: "session", provider: "claude", model: "claude-sonnet-5", env: {} });
    const noneAccount = await n[0].fetch({ account: "acc-1" });
    none.restore();
    assert.deepEqual(noneCards, [{ key: "setup", label: "Not set up", input: { account: null } }], "not connected: one set-up card on the Usage page");
    assert.deepEqual(noneReport, { status: "unavailable", problem: { kind: "no_quota", detail: none.mod.SETUP_NEEDED } });
    assert.match(none.mod.SETUP_NEEDED, /^Set up AI Router to see your team's AI accounts here: open AI Router in the sidebar/);
    assert.deepEqual(noneChat, [], "not connected: nothing on a chat's hover card");
    assert.deepEqual(noneAccount, { status: "error", error: "AI Router is not connected to a router: no endpoint URL set." });
    passed += 1;

    // Router down with nothing read yet: one card with the reason; then a back-off, answered from memory.
    const down = await fresh("usage-down", full);
    const d = [];
    contribute(down, fakeHost({ registerUsageSource: (s) => d.push(s) }).host);
    routerDown = true;
    const downCards = Discovered.parse(await d[0].discover());
    const downReport = await fetchCard(d[0], downCards[0]);
    routerDown = false;
    const asked = requested.length;
    const again = await d[0].discover();
    down.restore();
    assert.deepEqual(downCards, [{ key: "router", label: "OmniRoute", input: { account: null } }]);
    assert.equal(downReport.status, "error");
    assert.match(downReport.error, /^Accounts: /);
    assert.deepEqual(Discovered.parse(again), downCards, "backing off: the last answer again");
    assert.equal(requested.length, asked, "without asking the router");
    passed += 1;

    // The daemon refuses the source (a duplicate id, say): the rest of the plugin carries on, and says why in its log.
    const refused = await fresh("usage-refused", full);
    const warnings = [];
    const warn = console.warn;
    console.warn = (...args) => warnings.push(args.join(" "));
    try {
      contribute(refused, fakeHost({ registerUsageSource() { throw new Error("Duplicate usage source: ai-router"); } }).host);
    } finally {
      console.warn = warn;
      refused.restore();
    }
    assert.equal(refused.mod.usageSourceRegistered(), false);
    assert.match(warnings.join("\n"), /Usage page refused the AI Router source: Duplicate usage source: ai-router/);
    passed += 1;

    // Paseo 0.11.0-beta.5: one chat's context-window hover card asks discover(scope) for the
    // accounts that chat runs on. Paseo passes the runtime ("claude", "codex"), the model and
    // the chat's launch environment. The schema is beta.5's discover check, with `harness`.
    const Scoped = z.array(z.object({ key: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/), label: z.string().optional(), harness: z.string().optional(), input: z.json() }).strict());
    const sc = await fresh("usage-session", full);
    const ss = [];
    contribute(sc, fakeHost({ registerUsageSource: (x) => ss.push(x) }).host);
    const scoped = ss[0];
    const labelsFor = async (scope) => Scoped.parse(await scoped.discover(scope)).map((card) => card.label);
    const session = (provider, model, env = {}) => ({ kind: "session", provider, ...(model ? { model } : {}), env });
    const viaRouter = { ANTHROPIC_BASE_URL: LIVE, ANTHROPIC_AUTH_TOKEN: KEY, PATH: "/usr/bin" };
    const all = ["Claude #1", "Codex #1", "Codex #2"];
    const globalCards = Scoped.parse(await scoped.discover());
    assert.deepEqual(globalCards.map((c) => c.label), all, "beta.3/beta.4 call discover() with nothing: the Usage page, every account");
    assert.deepEqual(Scoped.parse(await scoped.discover({ kind: "global" })), globalCards, "beta.5's global scope: the same");
    assert.ok(globalCards.every((c) => c.harness === "OmniRoute"), "every login is OmniRoute's");
    const hoverStart = requested.length;
    const sessionCards = Scoped.parse(await scoped.discover(session("claude", "cc/claude-opus-5-5", viaRouter)));
    assert.deepEqual(sessionCards.map((c) => c.label), ["Claude #1"], "an AI Router chat on a cc/ model: the Claude accounts");
    assert.equal(sessionCards[0].key, globalCards[0].key, "the same key as its Usage-page card, so Paseo matches them");
    assert.deepEqual(await labelsFor(session("ai-router", "cc/claude-sonnet-5")), ["Claude #1"], "a later Paseo naming our provider id");
    assert.deepEqual(await labelsFor(session("claude", "cx/gpt-5.6-sol", viaRouter)), ["Codex #1", "Codex #2"], "cx/ on the AI Router provider: the Codex accounts");
    assert.deepEqual(await labelsFor(session("claude", "claude-opus-5-5[1m]", { ANTHROPIC_BASE_URL: `${LIVE}/` })), ["Claude #1"], "re-routed built-in Claude, Paseo's own model id");
    assert.deepEqual(await labelsFor(session("claude", undefined, viaRouter)), ["Claude #1"], "no model named: Claude Code's own default");
    assert.deepEqual(await labelsFor(session("codex", "cx/gpt-5.6-sol", { OPENAI_BASE_URL: `${LIVE}/v1`, OPENAI_API_KEY: KEY })), ["Codex #1", "Codex #2"], "Codex via OmniRoute");
    assert.deepEqual(await labelsFor(session("codex", "gpt-5.6-sol", { AI_ROUTER_API_KEY: KEY })), ["Codex #1", "Codex #2"], "re-routed built-in Codex: our key variable");
    assert.deepEqual(await labelsFor(session("claude", "auto/coding", viaRouter)), all, "an auto combo: OmniRoute may pick any account");
    assert.deepEqual(await labelsFor(session("claude", "claude-opus-5-5", { PATH: "/usr/bin" })), [], "built-in Claude on its own sign-in: none of ours");
    assert.deepEqual(await labelsFor(session("claude", "cc/claude-opus-5-5", { ANTHROPIC_BASE_URL: "https://api.anthropic.com" })), [], "pointed elsewhere: none");
    assert.deepEqual(await labelsFor(session("codex", "gpt-5.6-sol", {})), [], "native Codex: none");
    assert.deepEqual(await labelsFor(session("opencode", "glm/glm-5.2", {})), [], "another harness: none");
    assert.deepEqual(await labelsFor({ kind: "nonsense" }), all, "an unreadable scope is read as global");
    assert.deepEqual(requested.slice(hoverStart), [], "hovers reuse the Usage page's accounts read: no request of their own");
    // The call log in memory (Traffic, the Breakdown panel) names the account that served this chat: only that one.
    const tagged = { ...viaRouter, ANTHROPIC_CUSTOM_HEADERS: "X-Trace: 1\nx-omniroute-session-id: paseo-agent-1" };
    assert.deepEqual(await labelsFor(session("claude", "auto/coding", tagged)), all, "nothing read yet: every account it may use");
    await sc.mod.handleActivity({}, { paseo: sc.api });
    assert.deepEqual(await labelsFor(session("claude", "auto/coding", tagged)), ["Claude #1"], "the call log says Claude #1 served it");
    assert.deepEqual(await labelsFor(session("claude", "cx/gpt-5.6-sol", tagged)), ["Codex #1", "Codex #2"], "a serving account outside the model's accounts is ignored");
    // Key only: the one card that says how to see accounts, for routed chats only.
    const scBasic = await fresh("usage-session-basic", { router: "omniroute", endpoint: LIVE, apiKey: KEY });
    const sb = [];
    contribute(scBasic, fakeHost({ registerUsageSource: (x) => sb.push(x) }).host);
    assert.deepEqual(Scoped.parse(await sb[0].discover(session("claude", "cc/claude-opus-5-5", viaRouter))), [{ key: "router", label: "OmniRoute", harness: "OmniRoute", input: { account: null } }]);
    assert.deepEqual(await sb[0].discover(session("claude", "claude-opus-5-5", {})), []);
    scBasic.restore();
    sc.restore();
    for (const secret of [KEY, TOKEN]) assert.equal(JSON.stringify(sessionCards).includes(secret), false);
    passed += 1;

    // The mapping itself: Kimi, combos (members, pinned accounts, references, loops), the served account.
    const M = sc.mod;
    const acc = (id, provider, state = "healthy") => ({ id, provider, state });
    const accounts = [acc("c1", "claude"), acc("x1", "codex"), acc("x2", "codex"), acc("k1", "kimi-coding"), acc("c2", "claude", "disabled"), acc("g1", "glm")];
    const known = {
      owners: { "cc/claude-opus-5-5": "claude", "kmc/kimi-k2.6": "kimi-coding", "team-review": "combo", "outer": "combo", "loop-a": "combo", "pinned": "combo", "blank": "combo" },
      combos: {
        "team-review": { models: ["cc/claude-opus-5-5", "cx/gpt-6-sol"], providers: [], connections: [], refs: [] },
        outer: { models: [], providers: [], connections: [], refs: ["team-review"] },
        "loop-a": { models: ["loop-b"], providers: [], connections: [], refs: [] },
        "loop-b": { models: ["kmc/kimi-k2.6"], providers: [], connections: [], refs: ["loop-a"] },
        pinned: { models: [], providers: [], connections: ["x2"], refs: [] },
        blank: { models: [], providers: [], connections: [], refs: [] },
      },
    };
    known.owners["loop-b"] = "combo";
    const pick = (model, runtime = "claude", serving = null, models = known) => M.sessionAccounts({ model, runtime, accounts, models, serving }).map((a) => a.id);
    assert.deepEqual(pick("kmc/kimi-k2.6"), ["k1"], "kmc/ → Kimi");
    assert.deepEqual(pick("kmc/kimi-k2.6", "claude", null, null), ["k1"], "the prefix alone is enough before the first sync");
    assert.deepEqual(pick("cc/claude-opus-5-5"), ["c1"], "an account turned off in the router is left out");
    assert.deepEqual(pick("glm/glm-5.2"), ["g1"], "any other prefix: that provider");
    assert.deepEqual(pick("team-review"), ["c1", "x1", "x2"], "a combo: its members' accounts");
    assert.deepEqual(pick("outer"), ["c1", "x1", "x2"], "a combo that refers to another");
    assert.deepEqual(pick("loop-a"), ["k1"], "references that loop end");
    assert.deepEqual(pick("pinned"), ["x2"], "a step pinned to one account");
    assert.deepEqual(pick("blank"), ["c1", "x1", "x2", "k1", "g1"], "steps it can't read: any account");
    assert.deepEqual(pick("auto"), ["c1", "x1", "x2", "k1", "g1"], "auto: any account");
    assert.deepEqual(pick("my-combo", "claude", null, null), ["c1", "x1", "x2", "k1", "g1"], "a bare name the sync hasn't seen: most likely a combo");
    assert.deepEqual(pick("nope/model"), [], "a provider with no account here: none");
    assert.deepEqual(pick(undefined, "codex"), ["x1", "x2"], "no model on Codex: its default");
    assert.deepEqual(pick("team-review", "claude", "x2"), ["x2"], "the account OmniRoute's log says served it");
    assert.deepEqual(pick("cc/claude-opus-5-5", "claude", "x2"), ["c1"], "unless it can't serve this model");
    assert.deepEqual(M.usageScope(undefined), { kind: "global" });
    assert.deepEqual(M.usageScope({ kind: "session", provider: "claude", env: { A: "1", B: 2 } }), { kind: "session", provider: "claude", env: { A: "1" } });
    assert.equal(M.routedRuntime({ kind: "session", provider: "codex", env: { OPENAI_BASE_URL: `${LIVE}/v1/` } }, LIVE), "codex");
    assert.equal(M.routedRuntime({ kind: "session", provider: "claude", env: { ANTHROPIC_BASE_URL: `${LIVE}:1` } }, LIVE), null, "another port is another router");
    assert.equal(M.sessionTagFromEnv({ ANTHROPIC_CUSTOM_HEADERS: "Foo: bar\nX-OmniRoute-Session-Id: paseo-abc" }), "paseo-abc");
    assert.deepEqual(M.parseComboMembers({ combos: [
      { name: "team", models: ["cc/a", { model: "cx/b", provider: "codex", connectionId: "c1", allowedConnectionIds: ["c2"] }, { kind: "combo-ref", comboName: "other" }, {}] },
      { name: "auto/x", models: ["cc/a"] },
    ] }), { team: { models: ["cc/a", "cx/b"], providers: ["codex"], connections: ["c1", "c2"], refs: ["other"] } }, "OmniRoute's own auto combos are left to 'any'");
    passed += 1;

    // After a sync the model list and combo members are known; an unreadable custom combo means any account.
    const synced = await fresh("usage-session-synced", full);
    withCombos = true;
    await synced.mod.checkAutoSync(synced.api);
    withCombos = false;
    const sy = [];
    contribute(synced, fakeHost({ registerUsageSource: (x) => sy.push(x) }).host);
    const models = synced.mod.routedModels();
    assert.equal(models.owners["cx/gpt-5.6-sol"], "codex");
    assert.equal(models.owners["team-review"], "combo");
    assert.deepEqual(Scoped.parse(await sy[0].discover(session("claude", "team-review", viaRouter))).map((c) => c.label), all);
    synced.restore();
    passed += 1;
  }

  {
    // Release checks: GitHub's public API from the daemon, cached 6 hours (on disk too), quiet when offline.
    const t = await fresh("updates", full);
    const realFetch = globalThis.fetch;
    const github = [];
    let offline = false;
    const BIG = `## Highlights\n\n- **Routing**: better.\n- **Codex**: reset credits.\n\n${"x".repeat(100_000)}`;
    globalThis.fetch = async (url, init) => {
      if (!String(url).startsWith("https://api.github.com/")) return realFetch(url, init);
      github.push(String(url));
      if (offline) throw new TypeError("fetch failed");
      const omni = String(url).includes("diegosouzapw/OmniRoute");
      const body = omni
        ? [{ tag_name: "radar-export-latest" }, { tag_name: "v3.8.52", published_at: "2026-10-04T00:00:00Z", html_url: "https://github.com/diegosouzapw/OmniRoute/releases/tag/v3.8.52", body: BIG }, { tag_name: "v3.8.51", body: "" }]
        : [{ tag_name: "v0.15.1", published_at: "2026-10-05T01:47:40Z", html_url: "u", body: "- **Hotfix.** Chip." }];
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    };
    try {
      const first = await t.mod.handleUpdates({});
      t.mod.UpdatesSchema.parse(first);
      assert.deepEqual([first.router.running, first.router.latest.version, first.router.state, first.router.latest.highlights], ["3.8.50", "3.8.52", "behind", ["Routing: better.", "Codex: reset credits."]], "the running version comes from the read-token health check");
      assert.deepEqual([first.plugin.running, first.plugin.latest.version, first.plugin.state], [JSON.parse(readFileSync(new URL("../apps/paseo/package.json", import.meta.url), "utf8")).version, "0.15.1", "ahead"]);
      assert.deepEqual(github.map((u) => u.replace(/^https:\/\/api\.github\.com\/repos\//, "")).sort(), ["diegosouzapw/OmniRoute/releases?per_page=10", "itsjustanks/paseo-plugin-ai-router/releases?per_page=10"]);
      await t.mod.handleUpdates({});
      assert.equal(github.length, 2, "6 hours between checks");
      const saved = readFileSync(join(t.dir, "plugin-settings", "ai-router", "releases.json"), "utf8");
      assert.ok(saved.length < 2_000 && !saved.includes("xxxxxxxx"), "only versions and highlights are kept, never the release body");
      // A restart reads the saved answer instead of asking GitHub again.
      const again = await fresh("updates", full);
      writeFileSync(join(again.dir, "plugin-settings", "ai-router", "releases.json"), saved);
      offline = true;
      const restarted = await again.mod.handleUpdates({});
      assert.deepEqual([restarted.router.latest.version, restarted.router.error, github.length], ["3.8.52", null, 2]);
      // Offline with nothing saved: quiet, and the panel still answers.
      const cold = await fresh("updates-offline", full);
      const quiet = await cold.mod.handleUpdates({});
      cold.mod.UpdatesSchema.parse(quiet);
      assert.deepEqual([quiet.router.latest, quiet.router.state, quiet.plugin.state], [null, "unknown", "unknown"]);
      assert.match(quiet.router.error, /fetch failed/);
      cold.restore();
      again.restore();
      // A key-only daemon can't see the router's version; the release is still shown.
      const basic = await fresh("updates-basic", { router: "omniroute", endpoint: LIVE, apiKey: KEY });
      offline = false;
      const keyOnly = await basic.mod.handleUpdates({});
      assert.deepEqual([keyOnly.router.running, keyOnly.router.state, keyOnly.router.latest.version], [null, "unknown", "3.8.52"]);
      basic.restore();
    } finally {
      globalThis.fetch = realFetch;
      t.restore();
    }
    passed += 1;
  }

  console.log(`server: ${passed} scenarios passed`);
} finally {
  router.close();
  rmSync(home, { recursive: true, force: true });
}
