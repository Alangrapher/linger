import { Delete02Icon } from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { fieldControlClassName } from "@/components/ui/field";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusDot } from "@/features/local-computer/computer-row";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  addRelayNode,
  type RelayNode,
  relayNodesQueryKey,
  relayNodesQueryOptions,
  removeRelayNode,
  setRelayNodeEnabled,
} from "./phone-queries";
import { phonesMessages as m } from "./phones-settings.messages";

/**
 * The Relay nodes this computer keeps a link to. Phones away from its network
 * reach it through any enabled node and pick the fastest themselves; official
 * nodes can be turned off, custom ones also removed.
 */
export function RelayNodesSection() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const nodes = useQuery(relayNodesQueryOptions(client));
  const [url, setUrl] = useState("");
  const addErrorId = useId();
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: relayNodesQueryKey() });
  const add = useMutation({
    mutationFn: () => addRelayNode(client, url.trim()),
    onSuccess: async () => {
      setUrl("");
      await invalidate();
    },
  });
  const addError =
    add.error instanceof TeamHubError && add.error.code === "INVALID_RELAY_URL"
      ? t(m.invalidRelayUrl)
      : add.error instanceof TeamHubError && add.error.code === "RELAY_EXISTS"
        ? t(m.relayExists)
        : add.error instanceof TeamHubError &&
            add.error.code === "TOO_MANY_RELAYS"
          ? t(m.tooManyRelays)
          : add.error?.message;

  return (
    <section aria-labelledby="relay-nodes-title">
      <div className="px-4 pt-3 pb-1">
        <h2
          className="text-xs font-medium text-muted-foreground"
          id="relay-nodes-title"
        >
          {t(m.relaysTitle)}
        </h2>
      </div>
      {nodes.isPending ? (
        <div className="px-4 py-3">
          <Skeleton className="h-14 w-full" />
        </div>
      ) : nodes.isError ? (
        <div className="flex flex-col items-start gap-3 px-4 py-3">
          <FormFeedback tone="danger">{nodes.error.message}</FormFeedback>
          <Button onClick={() => void nodes.refetch()} size="compact">
            {t(commonMessages.retry)}
          </Button>
        </div>
      ) : (
        <>
          {nodes.data.links_off ? (
            <div className="px-4 pt-2 pb-1">
              <FormFeedback tone="warning">{t(m.relayLinksOff)}</FormFeedback>
            </div>
          ) : null}
          <ul aria-label={t(m.relaysTitle)} className="divide-inset">
            {nodes.data.items.map((node) => (
              <RelayNodeRow
                key={node.id}
                linksOff={nodes.data.links_off}
                node={node}
                onChanged={invalidate}
              />
            ))}
          </ul>
          <form
            className="border-t border-border/50 px-4 py-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (url.trim()) add.mutate();
            }}
          >
            <div className="flex items-center gap-2">
              <div className="ui-field-frame min-w-0 flex-1">
                <input
                  aria-describedby={addError ? addErrorId : undefined}
                  aria-invalid={addError ? true : undefined}
                  aria-label={t(m.relayUrlLabel)}
                  autoCapitalize="none"
                  autoComplete="off"
                  className={cn(fieldControlClassName, "font-mono text-xs")}
                  onChange={(event) => {
                    setUrl(event.target.value);
                    add.reset();
                  }}
                  placeholder="ws://203.0.113.7:7787"
                  spellCheck={false}
                  value={url}
                />
              </div>
              <Button
                disabled={!url.trim()}
                loading={add.isPending}
                tone="secondary"
                type="submit"
              >
                {t(m.addRelay)}
              </Button>
            </div>
            {addError ? (
              <p className="mt-1.5 text-xs text-destructive" id={addErrorId}>
                {addError}
              </p>
            ) : null}
          </form>
        </>
      )}
    </section>
  );
}

function RelayNodeRow({
  linksOff,
  node,
  onChanged,
}: {
  linksOff: boolean;
  node: RelayNode;
  onChanged: () => Promise<unknown>;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const toggle = useMutation({
    mutationFn: (enabled: boolean) =>
      setRelayNodeEnabled(client, node.id, enabled),
    onSettled: onChanged,
  });
  const remove = useMutation({
    mutationFn: () => removeRelayNode(client, node.id),
    onSettled: onChanged,
  });
  const state =
    !node.enabled || linksOff
      ? { tone: "neutral" as const, text: t(m.relayOff) }
      : node.connected
        ? { tone: "success" as const, text: t(m.relayConnected) }
        : { tone: "neutral" as const, text: t(m.relayConnecting) };
  return (
    <li className="flex items-center gap-3 px-4 py-2.5">
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-2 text-sm font-medium text-foreground">
          <span className="truncate">{node.label}</span>
          <span className="shrink-0 text-xs font-normal text-muted-foreground">
            {t(node.kind === "official" ? m.relayOfficial : m.relayCustom)}
          </span>
        </p>
        <p className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
          <StatusDot tone={state.tone} />
          <span>{state.text}</span>
          <span aria-hidden>·</span>
          <span className="truncate font-mono">{node.url}</span>
        </p>
      </div>
      {node.kind === "custom" ? (
        <Button
          aria-label={t(m.removeRelay, { name: node.label })}
          data-voice-risk="never"
          disabled={remove.isPending}
          onClick={() => remove.mutate()}
          size="compactIcon"
          tone="ghostDanger"
        >
          <Icon icon={Delete02Icon} size={14} />
        </Button>
      ) : null}
      <input
        aria-label={t(m.relayToggle, { name: node.label })}
        checked={node.enabled}
        className="agent-connector-switch shrink-0"
        disabled={toggle.isPending}
        onChange={(event) => toggle.mutate(event.target.checked)}
        role="switch"
        type="checkbox"
      />
    </li>
  );
}
