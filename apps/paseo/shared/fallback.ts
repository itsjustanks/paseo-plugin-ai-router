import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const FALLBACK_MARK = "ai-router.paid-vercel";
export const FALLBACK_PENDING = "ai-router.paid-vercel-pending";
export const fallbackCheck = defineRpc({
  name: "ai-router.fallback.check",
  input: z.object({}),
  output: z.object({ combo: z.string(), models: z.array(z.string()) }),
});
export const fallbackSet = defineRpc({
  name: "ai-router.fallback.set",
  input: z.object({
    agentId: z.string().uuid(),
    enabled: z.boolean(),
    nonce: z.string().min(8).max(100),
  }),
  output: z.object({ enabled: z.boolean() }),
});
