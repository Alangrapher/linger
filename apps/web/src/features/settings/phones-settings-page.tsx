import {
  Add01Icon,
  ArrowDown01Icon,
  SmartPhone01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { AutoHeight } from "@/components/ui/auto-height";
import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { relativeTime } from "@/features/local-computer/computer-relative-time";
import { StatusDot } from "@/features/local-computer/computer-row";
import { teamHubSessionQueryOptions } from "@/features/rooms/room-queries";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT, useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { DirectConnectionSection } from "./direct-connection-section";
import { PhonePairingDialog } from "./phone-pairing-dialog";
import {
  approvePairedPhone,
  type PairedPhone,
  pairedPhonesQueryKey,
  pairedPhonesQueryOptions,
  relayNodesQueryOptions,
  removePairedPhone,
} from "./phone-queries";
import { phonesMessages as m } from "./phones-settings.messages";
import { RelayNodesSection } from "./relay-nodes-section";
import { settingsMessages } from "./settings.messages";
import {
  SettingsCard,
  SettingsEmptyState,
  SettingsPage,
  SettingsSection,
  settingsCardClassName,
  settingsSurfaceClassName,
} from "./settings-ui";

const toastMs = 4_000;

/** Settings › Phones: pair the Mobile App with this computer and manage phones. */
export function PhonesSettingsPage() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const session = useQuery(teamHubSessionQueryOptions(client));
  const mobileEnabled = session.data?.mobile_enabled === true;
  const phones = useQuery({
    ...pairedPhonesQueryOptions(client),
    enabled: mobileEnabled,
  });
  const [pairing, setPairing] = useState(false);
  const [removing, setRemoving] = useState<PairedPhone>();
  const [pairedName, setPairedName] = useState<string>();

  useEffect(() => {
    if (!pairedName) return undefined;
    const timer = window.setTimeout(() => setPairedName(undefined), toastMs);
    return () => window.clearTimeout(timer);
  }, [pairedName]);

  const mobileDisabled =
    (session.data !== undefined && !mobileEnabled) ||
    (phones.isError &&
      phones.error instanceof TeamHubError &&
      phones.error.code === "MOBILE_NOT_AVAILABLE");

  if (session.isPending) {
    return (
      <SettingsPage title={t(settingsMessages.phones)}>
        <SettingsCard className="p-4">
          <Skeleton className="h-14 w-full" />
        </SettingsCard>
      </SettingsPage>
    );
  }

  if (session.isError) {
    return (
      <SettingsPage title={t(settingsMessages.phones)}>
        <div className="flex flex-col items-start gap-3">
          <FormFeedback tone="danger">{session.error.message}</FormFeedback>
          <Button onClick={() => void session.refetch()}>
            {t(commonMessages.retry)}
          </Button>
        </div>
      </SettingsPage>
    );
  }

  if (mobileDisabled) {
    return (
      <SettingsPage title={t(settingsMessages.phones)}>
        <SettingsEmptyState
          icon={<Icon icon={SmartPhone01Icon} size={20} />}
          title={t(m.comingSoonTitle)}
        />
      </SettingsPage>
    );
  }

  const phoneItems = phones.data?.items ?? [];
  const connectedCount = phoneItems.filter(
    (phone) => phone.status === "approved" && phone.connected,
  ).length;
  const pendingCount = phoneItems.filter(
    (phone) => phone.status === "pending",
  ).length;

  return (
    <SettingsPage
      actions={
        <Button
          disabled={!phones.data}
          onClick={() => {
            setPairedName(undefined);
            setPairing(true);
          }}
          tone="primary"
        >
          <Icon icon={Add01Icon} size={16} />
          {t(m.pairPhone)}
        </Button>
      }
      title={t(settingsMessages.phones)}
    >
      <SettingsSection
        actions={
          phoneItems.length > 0 ? (
            <div className="flex items-center gap-3 text-xs text-muted-foreground">
              {pendingCount > 0 ? (
                <span className="inline-flex items-center gap-1.5">
                  <StatusDot tone="warning" />
                  <span>{t(m.pendingCount, { count: pendingCount })}</span>
                </span>
              ) : null}
              {connectedCount > 0 ? (
                <span className="inline-flex items-center gap-1.5">
                  <StatusDot tone="success" />
                  <span>{t(m.connectedCount, { count: connectedCount })}</span>
                </span>
              ) : pendingCount === 0 ? (
                <span>{t(m.pairedCount, { count: phoneItems.length })}</span>
              ) : null}
            </div>
          ) : undefined
        }
        title={t(m.listLabel)}
      >
        {phones.isPending ? (
          <SettingsCard className="p-4">
            <Skeleton className="h-14 w-full" />
          </SettingsCard>
        ) : phones.isError ? (
          <div className="flex flex-col items-start gap-3">
            <FormFeedback tone="danger">{phones.error.message}</FormFeedback>
            <Button onClick={() => void phones.refetch()}>
              {t(commonMessages.retry)}
            </Button>
          </div>
        ) : phoneItems.length === 0 ? (
          <SettingsCard className="px-6 py-8 text-center text-sm text-muted-foreground">
            {t(m.empty)}
          </SettingsCard>
        ) : (
          <ul aria-label={t(m.listLabel)} className={settingsCardClassName}>
            {phoneItems.map((phone) => (
              <PhoneRow
                key={phone.id}
                onRemove={() => setRemoving(phone)}
                phone={phone}
              />
            ))}
          </ul>
        )}
      </SettingsSection>

      {phones.data ? <PhoneConnectionDisclosure /> : null}

      {pairing && phones.data ? (
        <PhonePairingDialog
          knownPhoneIds={phones.data.items.map((phone) => phone.id)}
          onClose={() => setPairing(false)}
          onPaired={(phone) => {
            setPairing(false);
            setPairedName(phone.name);
            void queryClient.invalidateQueries({
              queryKey: pairedPhonesQueryKey(),
            });
          }}
        />
      ) : null}

      {removing ? (
        <RemovePhoneDialog
          onClose={() => setRemoving(undefined)}
          phone={removing}
        />
      ) : null}

      {pairedName ? (
        <div className="pointer-events-none fixed inset-x-0 bottom-6 z-50 flex justify-center px-4">
          <p
            className="town-toast-enter flex items-center gap-2 rounded-xl bg-popover px-4 py-2.5 text-sm text-foreground shadow-lg"
            role="status"
          >
            <Icon className="text-app-success" icon={Tick02Icon} size={16} />
            {t(m.paired, { name: pairedName })}
          </p>
        </div>
      ) : null}
    </SettingsPage>
  );
}

/**
 * Collapsible networking disclosure: shows a live single-line connection
 * summary when folded and reveals direct LAN/Tailscale routes plus Relay node
 * controls when expanded.
 */
function PhoneConnectionDisclosure() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const nodes = useQuery(relayNodesQueryOptions(client));
  const [open, setOpen] = useState(false);

  const summaryParts: string[] = [];
  let needsAttention = false;

  if (nodes.isError) {
    needsAttention = true;
    summaryParts.push(t(m.directUnavailable));
  } else if (nodes.data) {
    if ((nodes.data.lan_addresses?.length ?? 0) > 0) {
      summaryParts.push(t(m.directLanTitle));
    }
    if ((nodes.data.tailscale_addresses?.length ?? 0) > 0) {
      summaryParts.push(t(m.tailscaleTitle));
    }
    if (nodes.data.links_off) {
      needsAttention = true;
      summaryParts.push(t(m.relaysOffSummary));
    } else {
      const linkedCount = nodes.data.items.filter(
        (node) => node.enabled && node.connected,
      ).length;
      const enabledCount = nodes.data.items.filter(
        (node) => node.enabled,
      ).length;
      if (linkedCount > 0) {
        summaryParts.push(t(m.relaysLinkedSummary, { count: linkedCount }));
      } else if (enabledCount > 0) {
        summaryParts.push(t(m.relayConnecting));
      } else {
        summaryParts.push(t(m.relaysOffSummary));
      }
    }
  }

  return (
    <section
      aria-label={t(m.connectionHeading)}
      className={cn("shrink-0 overflow-hidden", settingsSurfaceClassName)}
    >
      <button
        aria-expanded={open}
        className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={() => setOpen((current) => !current)}
        type="button"
      >
        <span className="flex min-w-0 flex-wrap items-center gap-2 text-xs font-medium text-muted-foreground">
          <span className="text-foreground">{t(m.connectionHeading)}</span>
          {summaryParts.length > 0 ? (
            <>
              <span aria-hidden="true">·</span>
              {needsAttention ? <StatusDot tone="warning" /> : null}
              <span>{summaryParts.join(" · ")}</span>
            </>
          ) : null}
        </span>
        <Icon
          className={cn(
            "shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
            open ? "rotate-0" : "-rotate-90",
          )}
          icon={ArrowDown01Icon}
          size={14}
        />
      </button>

      <AutoHeight open={open}>
        <div className="divide-y divide-border/50 border-t border-border/50">
          <DirectConnectionSection />
          <RelayNodesSection />
        </div>
      </AutoHeight>
    </section>
  );
}

function PhoneRow({
  onRemove,
  phone,
}: {
  onRemove: () => void;
  phone: PairedPhone;
}) {
  const translation = useTranslation();
  const { t } = translation;
  return (
    <li className="flex items-center gap-3 px-4 py-3">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/60 text-muted-foreground">
        <Icon icon={SmartPhone01Icon} size={14} />
      </span>
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-2 text-sm font-medium text-foreground">
          <span className="truncate">{phone.name}</span>
          <span className="shrink-0 text-xs font-normal text-muted-foreground">
            {t(phone.platform === "ios" ? m.iphone : m.android)}
          </span>
        </p>
        {phone.status === "pending" ? (
          <p className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
            <StatusDot tone="warning" />
            <span>{t(m.waitingApproval)}</span>
            <span aria-hidden>·</span>
            <span className="font-mono tabular-nums">
              {phone.confirmation_code}
            </span>
          </p>
        ) : (
          <p className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
            <StatusDot tone={phone.connected ? "success" : "neutral"} />
            <span>
              {phone.connected
                ? t(m.connectedNow)
                : t(m.lastSeen, {
                    time: relativeTime(phone.last_seen_at, translation),
                  })}
            </span>
            <span aria-hidden>·</span>
            <span>{t(phone.push_enabled ? m.pushOn : m.pushOff)}</span>
          </p>
        )}
      </div>
      {phone.status === "pending" ? <ApprovePhoneButton phone={phone} /> : null}
      <Button
        aria-label={t(m.removePhone, { name: phone.name })}
        data-voice-risk="never"
        onClick={onRemove}
        size="compact"
        tone="ghostDanger"
      >
        {t(commonMessages.remove)}
      </Button>
    </li>
  );
}

function ApprovePhoneButton({ phone }: { phone: PairedPhone }) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const approve = useMutation({
    mutationFn: () => approvePairedPhone(client, phone.id),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: pairedPhonesQueryKey() }),
  });
  return (
    <Button
      data-voice-risk="confirm"
      disabled={approve.isPending}
      onClick={() => approve.mutate()}
      size="compact"
      tone="primary"
    >
      {t(m.approve)}
    </Button>
  );
}

function RemovePhoneDialog({
  onClose,
  phone,
}: {
  onClose: () => void;
  phone: PairedPhone;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const remove = useMutation({
    mutationFn: () => removePairedPhone(client, phone.id),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: pairedPhonesQueryKey() });
      onClose();
    },
  });
  return (
    <ModalDialog
      description={t(m.removeDescription)}
      footer={
        <>
          <Button disabled={remove.isPending} onClick={onClose}>
            {t(commonMessages.cancel)}
          </Button>
          <Button
            data-voice-risk="never"
            loading={remove.isPending}
            onClick={() => remove.mutate()}
            tone="danger"
          >
            {t(commonMessages.remove)}
          </Button>
        </>
      }
      onClose={() => {
        if (!remove.isPending) onClose();
      }}
      size="sm"
      title={t(m.removeTitle, { name: phone.name })}
    >
      {remove.isError ? (
        <div className="px-5 py-4">
          <FormFeedback tone="danger">{remove.error.message}</FormFeedback>
        </div>
      ) : null}
    </ModalDialog>
  );
}
