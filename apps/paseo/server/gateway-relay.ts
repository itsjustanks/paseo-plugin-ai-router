import { randomBytes } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { request as requestHttps } from "node:https";
import type { AddressInfo } from "node:net";
import { pipeline } from "node:stream/promises";

type Route = { endpoint: string; combo: string; apiKey: string };
type Lease = { agentId: string; provider: string };
export function gatewayRelay(
  authorize: (agentId: string) => Promise<Route | null>,
  forward = requestHttps,
) {
  const sessions = new Map<string, Lease>();
  let server: ReturnType<typeof createServer> | undefined;
  let address: Promise<string> | undefined;
  function revoke(id: string) {
    for (const [key, lease] of sessions)
      if (lease.agentId === id) sessions.delete(key);
  }
  function error(res: ServerResponse, status: number, message: string) {
    if (res.destroyed || res.headersSent) {
      res.destroy();
      return;
    }
    res
      .writeHead(status, { "content-type": "application/json" })
      .end(JSON.stringify({ error: { message } }));
  }
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const token =
      req.headers.authorization?.replace(/^Bearer /i, "") ??
      req.headers["x-api-key"];
    const lease = typeof token === "string" ? sessions.get(token) : undefined;
    if (!lease)
      return error(res, 403, "Chat fallback permission is unavailable.");
    const paths =
      lease.provider === "claude"
        ? [
            "/v1/messages",
            "/v1/messages?beta=true",
            "/v1/messages/count_tokens",
            "/v1/messages/count_tokens?beta=true",
          ]
        : ["/v1/responses", "/v1/responses/compact"];
    if (req.method !== "POST" || !paths.includes(req.url ?? ""))
      return error(res, 404, "Unsupported gateway operation.");
    const route = await authorize(lease.agentId);
    if (!route || sessions.get(token as string) !== lease)
      return error(
        res,
        503,
        "Native subscription eligibility changed. Reopen the chat to check its route.",
      );
    if (res.destroyed) return;
    const headers: Record<string, string> = {
      authorization: "Bearer " + route.apiKey,
      "x-route-model": route.combo,
      "content-type": "application/json",
    };
    for (const name of ["anthropic-version", "anthropic-beta", "accept"]) {
      if (typeof req.headers[name] === "string")
        headers[name] = req.headers[name];
    }
    const upstream = forward(route.endpoint + req.url, {
      method: "POST",
      headers,
    });
    res.once("close", () => upstream.destroy());
    upstream.on("error", () => error(res, 502, "Gateway request failed."));
    upstream.on("response", (reply) => {
      res.writeHead(reply.statusCode ?? 502, {
        "content-type": reply.headers["content-type"] ?? "application/json",
      });
      void pipeline(reply, res).catch(() => upstream.destroy());
    });
    req.once("error", () => upstream.destroy());
    req.pipe(upstream);
  }
  return {
    async open(agentId: string, provider: string) {
      if (!address) {
        server = createServer((req, res) => {
          void handle(req, res).catch(() =>
            error(res, 503, "Could not verify the fallback policy."),
          );
        });
        const listening = server;
        address = new Promise<string>((resolve, reject) => {
          listening.once("error", reject);
          listening.listen(0, "127.0.0.1", () =>
            resolve(
              "http://127.0.0.1:" + (listening.address() as AddressInfo).port,
            ),
          );
        }).catch((error) => {
          address = undefined;
          throw error;
        });
      }
      const endpoint = await address;
      revoke(agentId);
      const token = randomBytes(32).toString("hex");
      sessions.set(token, { agentId, provider });
      return { endpoint, token };
    },
    active: (agentId: string) =>
      Array.from(sessions.values()).some((lease) => lease.agentId === agentId),
    revoke,
    close() {
      sessions.clear();
      server?.close();
      server?.closeAllConnections();
      server = undefined;
      address = undefined;
    },
  };
}
