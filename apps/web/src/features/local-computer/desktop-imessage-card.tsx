import { Add01Icon, Cancel01Icon } from "@hugeicons/core-free-icons";
import { useState, type FormEvent, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Spinner } from "@/components/ui/spinner";
import {
  ChannelCard,
  ChannelRow,
  type ChannelStatusTone,
} from "@/features/settings/channel-card";
import { useT } from "@/i18n/use-translation";

import {
  useDesktopIMessage,
  type DesktopIMessage,
  type DesktopIMessageError,
  type DesktopIMessageStatus,
} from "./desktop-imessage";
import { desktopIMessageMessages } from "./desktop-imessage.messages";

const m = desktopIMessageMessages;
type T = ReturnType<typeof useT>;

const RUNTIME_ERROR = {
  download_failed: m.downloadFailed,
  checksum_mismatch: m.checksumMismatch,
  extract_failed: m.extractFailed,
  executable_missing: m.executableMissing,
} satisfies Record<NonNullable<DesktopIMessageStatus["runtimeError"]>, unknown>;

const BRIDGE_DETAIL = {
  signed_out: m.signedOut,
  no_another_me: m.noAnotherMe,
  other_account: m.otherAccount,
  error: m.unreachable,
} satisfies Partial<Record<DesktopIMessageStatus["bridge"], unknown>>;

const ERROR = {
  invalid_handle: m.invalidHandle,
  too_many_handles: m.tooManyHandles,
  failed: m.failed,
} satisfies Record<DesktopIMessageError, unknown>;

export interface IMessageStatusMeta {
  label?: string;
  pending?: boolean;
  tone: ChannelStatusTone;
  detail?: string;
}

export function iMessageStatusMeta(
  status: DesktopIMessageStatus,
  t: T,
): IMessageStatusMeta {
  if (!status.enabled) {
    return { tone: "neutral" };
  }
  switch (status.bridge) {
    case "running":
      return { label: t(m.connected), tone: "success" };
    case "starting":
      return { label: t(m.connecting), pending: true, tone: "info" };
    case "stopped":
      return { label: t(m.setupNeeded), tone: "warning" };
    case "error":
      return {
        label: t(m.statusAttention),
        tone: "danger",
        detail: t(BRIDGE_DETAIL.error),
      };
    case "signed_out":
    case "no_another_me":
    case "other_account":
      return {
        label: t(m.statusAttention),
        tone: "warning",
        detail: t(BRIDGE_DETAIL[status.bridge]),
      };
  }
}

// Standalone wrapper used by isolated tests and callers outside ChannelsSettingsPage.
export function DesktopIMessageCard() {
  const imessage = useDesktopIMessage();
  if (!imessage?.status) return null;
  return <DesktopIMessageDetail imessage={imessage} status={imessage.status} />;
}

function ReadyLabel({ label }: { label: string }) {
  return <span className="text-xs font-medium text-app-success">{label}</span>;
}

function SetupRows({
  imessage,
  status,
}: {
  imessage: DesktopIMessage;
  status: DesktopIMessageStatus;
}) {
  const t = useT();
  const automationDenied = status.messagesAutomation === "denied";

  let runtimeAction: ReactNode;
  if (status.runtime === "ready") {
    runtimeAction = <ReadyLabel label={t(m.installed)} />;
  } else if (status.runtime === "installing") {
    runtimeAction = (
      <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
        <Spinner size={12} />
        {t(m.installing)}
      </span>
    );
  } else if (status.runtime === "failed") {
    runtimeAction = (
      <Button
        className="px-3"
        onClick={() => imessage.act("retry_install")}
        size="compact"
        tone="subtle"
      >
        {t(m.retry)}
      </Button>
    );
  } else {
    runtimeAction = (
      <span className="text-xs text-muted-foreground">{t(m.notInstalled)}</span>
    );
  }

  let signedInAction: ReactNode;
  if (status.iMessageSignedIn === "yes") {
    signedInAction = <ReadyLabel label={t(m.signedInYes)} />;
  } else if (status.iMessageSignedIn === "no") {
    signedInAction = (
      <span className="text-xs font-medium text-app-warning">
        {t(m.notSignedIn)}
      </span>
    );
  } else {
    signedInAction = (
      <span className="text-xs text-muted-foreground">{t(m.pending)}</span>
    );
  }

  return (
    <section aria-label={t(m.setup)}>
      <h3 className="mb-2 px-1 text-xs font-medium text-muted-foreground">
        {t(m.setup)}
      </h3>
      <div className="divide-y divide-border/60 rounded-2xl bg-card shadow-outline">
        <ChannelRow
          action={runtimeAction}
          description={
            status.runtime === "failed"
              ? t(RUNTIME_ERROR[status.runtimeError ?? "download_failed"])
              : t(m.componentHint)
          }
          title={t(m.component)}
        />

        <ChannelRow
          action={
            status.fullDisk === "granted" ? (
              <ReadyLabel label={t(m.allowed)} />
            ) : (
              <Button
                className="px-3"
                onClick={() => imessage.act("open_full_disk_settings")}
                size="compact"
                tone="subtle"
              >
                {t(m.openSettings)}
              </Button>
            )
          }
          description={t(
            status.fullDisk === "messagesNotSetUp"
              ? m.messagesNotSetUp
              : m.fullDiskHint,
          )}
          title={t(m.fullDisk)}
        />

        <ChannelRow
          action={
            status.messagesAutomation === "granted" ? (
              <ReadyLabel label={t(m.allowed)} />
            ) : (
              <Button
                className="px-3"
                onClick={() =>
                  imessage.act(
                    automationDenied
                      ? "open_automation_settings"
                      : "request_automation",
                  )
                }
                size="compact"
                tone="subtle"
              >
                {t(automationDenied ? m.openSettings : m.allow)}
              </Button>
            )
          }
          description={t(
            automationDenied ? m.automationDenied : m.automationHint,
          )}
          title={t(m.controlMessages)}
        />

        <ChannelRow
          action={signedInAction}
          description={
            status.iMessageSignedIn === "yes"
              ? (status.iMessageAccount ?? t(m.signedInYesHint))
              : t(
                  status.iMessageSignedIn === "no"
                    ? m.signedInNo
                    : m.signedInUnknown,
                )
          }
          title={t(m.signedIn)}
        />
      </div>
    </section>
  );
}

/** Dedicated iMessage channel detail view rendered inside Settings › Channels. */
export function DesktopIMessageDetail({
  imessage,
  status,
}: {
  imessage: DesktopIMessage;
  status: DesktopIMessageStatus;
}) {
  const t = useT();
  const [handlesOpen, setHandlesOpen] = useState(false);
  const statusMeta = iMessageStatusMeta(status, t);
  const generalError =
    imessage.error === "failed" ? t(ERROR.failed) : undefined;
  const handleError =
    imessage.error === "invalid_handle" || imessage.error === "too_many_handles"
      ? t(ERROR[imessage.error])
      : undefined;

  const notice =
    statusMeta.detail || generalError ? (
      <div className="space-y-2">
        {statusMeta.detail ? (
          <FormFeedback tone={statusMeta.tone === "danger" ? "danger" : "info"}>
            {statusMeta.detail}
          </FormFeedback>
        ) : null}
        {generalError ? (
          <FormFeedback tone="danger">{generalError}</FormFeedback>
        ) : null}
      </div>
    ) : undefined;

  return (
    <div className="flex flex-col gap-5">
      <ChannelCard
        channel="imessage"
        dimmed={!status.enabled}
        enabled={status.enabled}
        notice={notice}
        onToggle={() => void imessage.set({ enabled: !status.enabled })}
        statusLabel={statusMeta.label}
        statusPending={statusMeta.pending}
        statusTone={statusMeta.tone}
        subtitle={
          status.enabled && status.iMessageAccount
            ? status.iMessageAccount
            : t(m.subtitle)
        }
        switchDisabled={imessage.pending}
        switchLabel={t(m.useIMessage)}
        title={t(m.label)}
      />

      {status.enabled ? (
        <>
          <section className="divide-y divide-border/60 rounded-2xl bg-card shadow-outline">
            <ChannelRow
              action={
                <Button
                  className="px-3"
                  onClick={() => setHandlesOpen(true)}
                  size="compact"
                  tone="subtle"
                >
                  {t(m.manage)}
                </Button>
              }
              description={
                status.handles.length > 0
                  ? status.handles.join(" · ")
                  : t(m.handlesEmptyHint)
              }
              title={t(m.handlesLabel)}
            />
          </section>

          <SetupRows imessage={imessage} status={status} />
        </>
      ) : null}

      {handlesOpen && status.enabled ? (
        <IMessageHandlesDialog
          error={handleError}
          handles={status.handles}
          imessage={imessage}
          onClose={() => setHandlesOpen(false)}
        />
      ) : null}
    </div>
  );
}

function IMessageHandlesDialog({
  error,
  handles,
  imessage,
  onClose,
}: {
  error?: string;
  handles: readonly string[];
  imessage: DesktopIMessage;
  onClose: () => void;
}) {
  const t = useT();
  const [draft, setDraft] = useState("");
  const hasDraft = Boolean(draft.trim());

  async function add(event: FormEvent) {
    event.preventDefault();
    if (!draft.trim()) return;
    if (await imessage.set({ handles: [...handles, draft] })) setDraft("");
  }

  return (
    <ModalDialog
      closeOnBackdrop
      description={t(m.handlesHint)}
      onClose={onClose}
      size="sm"
      title={t(m.handlesLabel)}
    >
      <div className="space-y-4 px-5 pt-2 pb-5">
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => void add(event)}
        >
          <input
            aria-label={t(m.handleInput)}
            className="h-9 min-w-0 flex-1 rounded-lg border border-border bg-background px-3 text-sm text-foreground placeholder:text-app-placeholder transition-colors focus:border-foreground/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-autofocus=""
            onChange={(event) => setDraft(event.target.value)}
            placeholder={t(m.handlePlaceholder)}
            value={draft}
          />
          <Button
            className="px-3"
            disabled={imessage.pending || !hasDraft}
            size="compact"
            tone={hasDraft ? "primary" : "subtle"}
            type="submit"
          >
            <Icon icon={Add01Icon} size={13} />
            {t(m.add)}
          </Button>
        </form>

        {error ? (
          <p className="text-xs text-app-danger" role="alert">
            {error}
          </p>
        ) : null}

        {handles.length > 0 ? (
          <div className="divide-y divide-border/60 rounded-xl border border-border/70">
            {handles.map((handle) => (
              <div
                className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                key={handle}
              >
                <span className="min-w-0 truncate text-sm text-foreground">
                  {handle}
                </span>
                <button
                  aria-label={t(m.removeHandle, { handle })}
                  className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
                  data-voice-risk="never"
                  disabled={imessage.pending}
                  onClick={() =>
                    void imessage.set({
                      handles: handles.filter((item) => item !== handle),
                    })
                  }
                  type="button"
                >
                  <Icon icon={Cancel01Icon} size={13} />
                </button>
              </div>
            ))}
          </div>
        ) : (
          <p className="py-2 text-center text-xs text-muted-foreground">
            {t(m.handlesEmptyModal)}
          </p>
        )}
      </div>
    </ModalDialog>
  );
}
