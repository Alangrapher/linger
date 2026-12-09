import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { StatusDot } from "@/features/local-computer/computer-row";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { relayNodesQueryOptions } from "./phone-queries";
import { phonesMessages as m } from "./phones-settings.messages";

/**
 * Direct-connection routes this computer advertises to paired phones: local
 * Wi-Fi (RFC 1918) and Tailscale (RFC 6598 100.64.0.0/10). Shares the
 * `/v0/mobile/relays` query with RelayNodesSection so no extra poll runs.
 */
export function DirectConnectionSection() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const nodes = useQuery(relayNodesQueryOptions(client));
  const [guideOpen, setGuideOpen] = useState(false);

  if (
    !nodes.data ||
    (nodes.data.lan_addresses === undefined &&
      nodes.data.tailscale_addresses === undefined)
  ) {
    return null;
  }

  const lanAddresses = nodes.data.lan_addresses ?? [];
  const tailscaleAddresses = nodes.data.tailscale_addresses ?? [];
  const tailscaleReady = tailscaleAddresses.length > 0;

  return (
    <section aria-labelledby="direct-connection-title">
      <div className="px-4 pt-3 pb-1">
        <h2
          className="text-xs font-medium text-muted-foreground"
          id="direct-connection-title"
        >
          {t(m.directTitle)}
        </h2>
      </div>

      <ul aria-label={t(m.directTitle)} className="divide-inset">
        <li className="flex items-center justify-between gap-3 px-4 py-2.5">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-foreground">
              {t(m.directLanTitle)}
            </p>
            {lanAddresses.length > 0 ? (
              <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
                {lanAddresses.join(", ")}
              </p>
            ) : null}
          </div>
          <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
            <StatusDot tone={lanAddresses.length > 0 ? "success" : "neutral"} />
            {lanAddresses.length > 0
              ? t(m.directReady)
              : t(m.directUnavailable)}
          </span>
        </li>

        <li className="flex flex-col gap-2.5 px-4 py-2.5">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <p className="flex items-center gap-2 text-sm font-medium text-foreground">
                <span>{t(m.tailscaleTitle)}</span>
                <span className="shrink-0 text-xs font-normal text-muted-foreground">
                  {t(m.tailscaleBadge)}
                </span>
              </p>
              {tailscaleReady ? (
                <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
                  {tailscaleAddresses.join(", ")}
                </p>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                <StatusDot tone={tailscaleReady ? "success" : "neutral"} />
                {tailscaleReady
                  ? t(m.tailscaleDetected)
                  : t(m.tailscaleNotDetected)}
              </span>
              {!tailscaleReady ? (
                <Button
                  aria-expanded={guideOpen}
                  onClick={() => setGuideOpen((open) => !open)}
                  size="compact"
                  tone="ghost"
                >
                  {t(guideOpen ? m.tailscaleHideGuide : m.tailscaleSetupGuide)}
                </Button>
              ) : null}
            </div>
          </div>

          {!tailscaleReady && guideOpen ? (
            <ol className="flex flex-col gap-1 rounded-xl bg-muted/45 px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground">
              <li>{t(m.tailscaleStep1)}</li>
              <li>{t(m.tailscaleStep2)}</li>
              <li>{t(m.tailscaleStep3)}</li>
            </ol>
          ) : null}
        </li>
      </ul>
    </section>
  );
}
