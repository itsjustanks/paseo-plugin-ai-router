import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { createHostClient } from "paseo-host-client/node";
import { z } from "zod";
import { paseoHome } from "./store";

const row = z.object({
  family: z.string(),
  auth: z.string(),
  status: z.string(),
  disabled: z.boolean(),
  usage: z
    .object({
      fetchedAt: z.string(),
      error: z.string().nullable(),
      cached: z.boolean(),
      windows: z.array(
        z.object({
          id: z.string(),
          usedPercent: z.number().min(0).max(100),
          resetsAt: z.string().nullable(),
        }),
      ),
    })
    .nullable(),
});
export type PoolState = "available" | "exhausted" | "unknown";
export function subscriptionPool(value: unknown, now = Date.now()): PoolState {
  const state = z.object({ accounts: z.array(row) }).safeParse(value);
  if (!state.success) return "unknown";
  const families = new Set<string>();
  let uncertain = false;
  for (const account of state.data.accounts) {
    if (
      account.disabled ||
      account.auth !== "subscription" ||
      !["claude", "codex"].includes(account.family)
    )
      continue;
    families.add(account.family);
    const usage = account.usage;
    const age = now - Date.parse(usage?.fetchedAt ?? "");
    if (
      !usage ||
      usage.cached ||
      usage.error !== null ||
      !(age >= 0 && age < 180_000) ||
      !["ready", "limited"].includes(account.status)
    ) {
      uncertain = true;
      continue;
    }
    // Family-wide quota only. A full Fable/Opus window or an owner ceiling does not exhaust a subscription.
    const ids =
      account.family === "claude"
        ? ["five_hour", "seven_day"]
        : ["primary", "secondary"];
    const windows = usage.windows.filter(
      (w) => ids.includes(w.id) && Date.parse(w.resetsAt ?? "") > now,
    );
    if (windows.some((w) => w.usedPercent === 100)) continue;
    if (windows.length && account.status === "ready") return "available";
    uncertain = true;
  }
  return families.size === 2 && !uncertain ? "exhausted" : "unknown";
}

const exec = promisify(execFile);
let endpoint: string | undefined;
async function localAddress() {
  if (endpoint) return endpoint;
  const args = ["daemon", "status", "--home", paseoHome(), "--json"];
  const result = await exec("paseo", args, { timeout: 3000 }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" || process.platform !== "darwin") throw error;
      return exec(
        "/Applications/Paseo.app/Contents/Resources/bin/paseo",
        args,
        { timeout: 3000 },
      );
    },
  );
  const listen = z
    .string()
    .parse(JSON.parse(result.stdout).listen)
    .replace(/^(localhost|0\.0\.0\.0):/, "127.0.0.1:");
  if (!/^(127\.0\.0\.1|\[::1\]):\d+$/.test(listen))
    throw Error("Local Paseo address unavailable");
  return (endpoint = listen);
}
async function readPool(): Promise<PoolState> {
  const client = createHostClient(await localAddress(), {
    clientId: randomUUID(),
    clientType: "cli",
    connectTimeoutMs: 3000,
    reconnect: { enabled: false },
    localCredential: async () =>
      (
        await readFile(join(paseoHome(), "local-credential"), "utf8").catch(
          () => "",
        )
      ).trim() || undefined,
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        await client.connect();
        const get = async (refreshUsage: boolean) =>
          subscriptionPool(
            await client.invokePluginRpc("zerosub", "zerosub.state", {
              refreshUsage,
            }),
          );
        const cached = await get(false);
        return cached === "unknown" ? get(true) : cached;
      })(),
      new Promise<PoolState>((resolve) => {
        timer = setTimeout(() => resolve("unknown"), 9000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    await client.close();
  }
}
let checking: Promise<PoolState> | undefined;
export function currentPool(): Promise<PoolState> {
  return (checking ??= readPool()
    .catch((): PoolState => {
      endpoint = undefined;
      return "unknown";
    })
    .finally(() => {
      checking = undefined;
    }));
}
