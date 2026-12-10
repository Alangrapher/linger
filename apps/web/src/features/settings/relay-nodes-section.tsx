import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusDot } from "@/features/local-computer/computer-row";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import {
  relayNodesQueryKey,
  relayNodesQueryOptions,
  setRelaysEnabled,
} from "./phone-queries";
import { phonesMessages as m } from "./phones-settings.messages";

/**
 * Single-row Relay card parallel to DirectConnectionSection. Persists the
 * deployment-wide Relay master switch atomically via `PATCH /v0/mobile/relays`
 * so pausing and resuming Relay preserves every active official or custom
 * endpoint (and any disabled endpoint) across page unmounts and restarts, while
 * paired phones automatically select the lowest-latency active route.
 */
export function RelaySection() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const nodes = useQuery(relayNodesQueryOptions(client));

  const toggle = useMutation({
    mutationFn: (nextEnabled: boolean) => setRelaysEnabled(client, nextEnabled),
    onSuccess: (updated) => {
      queryClient.setQueryData(relayNodesQueryKey(), updated);
    },
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: relayNodesQueryKey() }),
  });

  const unavailable = Boolean(
    nodes.data && (nodes.data.links_off || nodes.data.items.length === 0),
  );
  const masterEnabled = nodes.data?.enabled ?? true;
  const enabled = Boolean(
    nodes.data &&
    !unavailable &&
    masterEnabled &&
    nodes.data.items.some((node) => node.enabled),
  );
  const connected = Boolean(
    nodes.data &&
    enabled &&
    nodes.data.items.some((node) => node.enabled && node.connected),
  );
  const status = unavailable
    ? { tone: "neutral" as const, text: t(m.relayUnavailable) }
    : !enabled
      ? { tone: "neutral" as const, text: t(m.relayOff) }
      : connected
        ? { tone: "success" as const, text: t(m.relayConnected) }
        : { tone: "neutral" as const, text: t(m.relayConnecting) };

  return (
    <section aria-labelledby="relay-title" className="flex flex-col gap-3">
      <h2 className="text-sm font-medium text-foreground" id="relay-title">
        {t(m.relayTitle)}
      </h2>
      {nodes.isPending ? (
        <Skeleton className="h-18 w-full" />
      ) : nodes.isError ? (
        <div className="flex flex-col items-start gap-3">
          <FormFeedback tone="danger">{nodes.error.message}</FormFeedback>
          <Button onClick={() => void nodes.refetch()}>
            {t(commonMessages.retry)}
          </Button>
        </div>
      ) : (
        <>
          <div className="rounded-2xl border border-border bg-background">
            <div className="flex items-center gap-3 px-6 py-4">
              <div className="min-w-0 flex-1">
                <p className="text-sm text-foreground">{t(m.relayTitle)}</p>
                <p className="flex items-center gap-1.5 text-sm text-muted-foreground">
                  <StatusDot tone={status.tone} />
                  {status.text}
                </p>
              </div>
              <button
                aria-checked={enabled}
                aria-label={t(m.relayToggle)}
                className={`relative h-4 w-7 shrink-0 rounded-full shadow-sm transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 ${enabled ? "bg-primary" : "bg-input"}`}
                disabled={unavailable || toggle.isPending}
                onClick={() => {
                  toggle.reset();
                  toggle.mutate(!enabled);
                }}
                role="switch"
                type="button"
              >
                <span
                  className={`absolute left-0 top-0.5 size-3 rounded-full bg-card shadow-sm transition-transform duration-150 ${enabled ? "translate-x-3.5" : "translate-x-0.5"}`}
                />
              </button>
            </div>
          </div>
          {toggle.isError ? (
            <FormFeedback tone="danger">{toggle.error.message}</FormFeedback>
          ) : null}
        </>
      )}
    </section>
  );
}
