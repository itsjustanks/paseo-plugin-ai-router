import React, { type ComponentType } from "react";
import * as sdk from "@getpaseo/plugin/client";
import * as ui from "@getpaseo/plugin/client/ui";
import type { AlertStore } from "./alerts";
import {
  FALLBACK_MARK,
  FALLBACK_PENDING,
  fallbackSet,
  fallbackComposer,
} from "../shared/fallback";

type Composer = {
  context: string;
  agent: { provider: string | null; metadata: Record<string, unknown> };
  setMetadata(patch: Record<string, string | null>): Promise<void>;
};
type Choice = { id: string; label: string; description?: string };
type Control = ComponentType<{
  icon: string;
  title: string;
  value: Choice;
  search(input: { query: string }): Promise<Choice[]>;
  onSelect(input: { item: Choice }): Promise<void>;
}>;
const choices = [
  {
    id: "off",
    label: "Vercel fallback off",
    description: "Return this idle chat to its ordinary provider.",
  },
  {
    id: "on",
    label: "Allow paid Vercel fallback",
    description:
      "Use ZeroSub first. Allow Vercel charges only after all Claude and Codex subscriptions reach their limits.",
  },
];
const BIND = "ai-router.route-request";
export function registerPaidControl(
  client: sdk.PluginClientContext,
  store: AlertStore,
) {
  const modern = client as unknown as {
    addComposerItem?(item: {
      id: string;
      Component: ComponentType;
    }): () => void;
    composers?(selector: { agentId: string }): readonly Composer[];
  };
  const { useComposer } = sdk as unknown as { useComposer?: () => Composer };
  const { Combobox } = ui as unknown as { Combobox?: Control };
  if (!useComposer || !Combobox || !modern.composers || !modern.addComposerItem)
    return;
  return modern.addComposerItem({
    id: "paid-vercel-fallback",
    Component: function PaidFallback() {
      const composer = useComposer();
      if (
        composer.context !== "agent" ||
        !["claude", "codex"].includes(composer.agent.provider ?? "")
      )
        return null;
      const metadata = composer.agent.metadata;
      const value = metadata[FALLBACK_PENDING]
        ? { id: "pending", label: "Check fallback route" }
        : metadata[FALLBACK_MARK]
          ? choices[1]
          : choices[0];
      return (
        <Combobox
          title="Allow paid Vercel fallback"
          icon="Route"
          value={value}
          search={async ({ query }) =>
            choices.filter((c) =>
              c.label.toLowerCase().includes(query.toLowerCase()),
            )
          }
          onSelect={async ({ item }) => {
            // The mounted composer has no public agent ID. Bind this click to its model, even if focus moves.
            const nonce =
              String(Date.now()) + "-" + Math.random().toString(36).slice(2);
            await composer.setMetadata({ [BIND]: nonce });
            try {
              for (let attempt = 0; attempt < 10; attempt++) {
                const match = store
                  .agents()
                  .filter(
                    ({ agentId }) =>
                      modern.composers!({ agentId })[0]?.agent.metadata[
                        BIND
                      ] === nonce,
                  );
                if (match.length > 1) break;
                if (match.length === 1) {
                  await client.rpc(fallbackSet, {
                    agentId: match[0].agentId,
                    enabled: item.id === "on",
                    nonce,
                  });
                  return;
                }
                await new Promise((done) => setTimeout(done, 100));
              }
              const { agentId } = await client.rpc(fallbackComposer, { nonce });
              if (agentId) {
                await client.rpc(fallbackSet, {
                  agentId,
                  enabled: item.id === "on",
                  nonce,
                });
                return;
              }
              throw Error(
                "Paseo could not identify this chat. Reopen its tab and try again.",
              );
            } finally {
              await composer.setMetadata({ [BIND]: null });
            }
          }}
        />
      );
    },
  });
}
