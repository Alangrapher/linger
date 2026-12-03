import {
  Add01Icon,
  Cancel01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";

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
import { QrCodeGraphic } from "@/features/settings/qr-code-graphic";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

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

type StepState = "done" | "now" | "later";

interface SetupStep {
  readonly done: boolean;
  readonly title: string;
  readonly detail?: string;
  readonly action?: ReactNode;
}

// The checks still to pass, one at a time: only the first open step offers
// its action, so the next thing to do is always clear.
function SetupSteps({ steps }: { steps: readonly SetupStep[] }) {
  const t = useT();
  const current = steps.findIndex((step) => !step.done);
  if (current === -1) return null;
  return (
    <ol
      aria-label={t(m.setup)}
      className="rounded-2xl bg-card py-1.5 shadow-outline"
    >
      {steps.map((step, index) => {
        const state: StepState = step.done
          ? "done"
          : index === current
            ? "now"
            : "later";
        return (
          <li
            aria-current={state === "now" ? "step" : undefined}
            className={cn(
              "flex min-h-14 items-center gap-3 px-4 py-2.5",
              state === "later" && "opacity-50",
            )}
            key={step.title}
          >
            <span
              className={cn(
                "grid size-6 shrink-0 place-items-center rounded-full text-xs font-semibold tabular-nums",
                state === "done" &&
                  "bg-[var(--app-status-success-surface)] text-app-success",
                state === "now" && "bg-foreground text-background",
                state === "later" && "bg-muted text-muted-foreground",
              )}
            >
              {state === "done" ? (
                <Icon icon={Tick02Icon} size={13} />
              ) : (
                index + 1
              )}
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-foreground">
                {step.title}
              </p>
              {state === "now" && step.detail ? (
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {step.detail}
                </p>
              ) : null}
            </div>
            {state === "now" && step.action ? (
              <div className="shrink-0">{step.action}</div>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}

function setupSteps(
  status: DesktopIMessageStatus,
  imessage: DesktopIMessage,
  t: T,
): SetupStep[] {
  const automationDenied = status.messagesAutomation === "denied";
  return [
    {
      done: status.runtime === "ready",
      title: t(m.component),
      detail:
        status.runtime === "failed"
          ? t(RUNTIME_ERROR[status.runtimeError ?? "download_failed"])
          : undefined,
      action:
        status.runtime === "failed" ? (
          <Button
            onClick={() => imessage.act("retry_install")}
            size="compact"
            tone="subtle"
          >
            {t(m.retry)}
          </Button>
        ) : (
          <Spinner size={14} />
        ),
    },
    {
      done: status.fullDisk === "granted",
      title: t(m.fullDisk),
      detail:
        status.fullDisk === "messagesNotSetUp"
          ? t(m.messagesNotSetUp)
          : undefined,
      action: (
        <Button
          onClick={() => imessage.act("open_full_disk_settings")}
          size="compact"
          tone="subtle"
        >
          {t(m.openSettings)}
        </Button>
      ),
    },
    {
      done: status.messagesAutomation === "granted",
      title: t(m.controlMessages),
      action: (
        <Button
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
      ),
    },
    {
      done: status.iMessageSignedIn === "yes",
      title: t(m.signInAgentAccount),
    },
  ];
}

// The person texts a one-time code from their iPhone: the QR opens Messages
// addressed to Another Me with the text filled in, and the Mac adds the
// handle it arrives from.
function PairingPanel({
  account,
  imessage,
  onAddManually,
  pairing,
}: {
  account: string;
  imessage: DesktopIMessage;
  onAddManually: () => void;
  pairing: DesktopIMessageStatus["pairing"];
}) {
  const t = useT();
  const [requested, setRequested] = useState(false);
  // One code per visit, even when Strict Mode runs the effect twice.
  const asked = useRef(false);
  useEffect(() => {
    if (pairing || asked.current) return;
    asked.current = true;
    setRequested(true);
    imessage.act("start_pairing");
  }, [imessage, pairing]);

  // Messages lists every address of the account; any one reaches it.
  const address = account.split(" · ")[0];
  const link = pairing
    ? `sms:${address}&body=${encodeURIComponent(
        t(m.pairingText, { code: pairing.code }),
      )}`
    : undefined;
  return (
    <section className="flex flex-col items-center gap-4 rounded-2xl bg-card px-5 py-6 text-center shadow-outline sm:flex-row sm:items-center sm:text-left">
      {link ? (
        <QrCodeGraphic
          className="size-40 shrink-0"
          label={t(m.qrAlt)}
          value={link}
        />
      ) : (
        <div className="grid size-40 shrink-0 place-items-center rounded-xl bg-muted">
          {requested ? (
            <Button
              onClick={() => imessage.act("start_pairing")}
              size="compact"
              tone="subtle"
            >
              {t(m.refreshCode)}
            </Button>
          ) : (
            <Spinner size={16} />
          )}
        </div>
      )}
      <div className="min-w-0 flex-1">
        <p className="text-[15px] font-medium text-foreground">
          {t(m.pairingTitle)}
        </p>
        <Button
          className="mt-2 -ml-2.5"
          onClick={onAddManually}
          size="compact"
          tone="ghost"
        >
          {t(m.addManually)}
        </Button>
      </div>
    </section>
  );
}

// Explains, before anything is set up, why Messages on this Mac needs an
// Apple ID of Another Me's own and what that costs the person.
function IMessageIntroDialog({
  onCancel,
  onContinue,
}: {
  onCancel: () => void;
  onContinue: () => void;
}) {
  const t = useT();
  return (
    <ModalDialog
      description={t(m.introBody)}
      footer={
        <>
          <Button onClick={onCancel}>{t(commonMessages.cancel)}</Button>
          <Button data-autofocus="" onClick={onContinue} tone="primary">
            {t(m.continue)}
          </Button>
        </>
      }
      onClose={onCancel}
      size="sm"
      title={t(m.introTitle)}
    >
      <div className="space-y-3 px-5 pt-1 pb-2">
        <FormFeedback tone="warning">{t(m.introCost)}</FormFeedback>
        <a
          className="inline-block text-sm font-medium text-app-link underline-offset-2 hover:underline"
          href={APPLE_ID_URL}
          rel="noreferrer"
          target="_blank"
        >
          {t(m.createAppleId)}
        </a>
      </div>
    </ModalDialog>
  );
}

const APPLE_ID_URL = "https://account.apple.com/account";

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
  const [introOpen, setIntroOpen] = useState(false);
  const statusMeta = iMessageStatusMeta(status, t);
  const generalError =
    imessage.error === "failed" ? t(ERROR.failed) : undefined;
  const handleError =
    imessage.error === "invalid_handle" || imessage.error === "too_many_handles"
      ? t(ERROR[imessage.error])
      : undefined;
  const steps = setupSteps(status, imessage, t);
  const setUp = steps.every((step) => step.done);
  const account = status.iMessageAccount;
  const ownAccount =
    account !== undefined &&
    status.handles.some(
      (handle) => handle.toLowerCase() === account.toLowerCase(),
    );

  const notice =
    statusMeta.detail || generalError || ownAccount ? (
      <div className="space-y-2">
        {ownAccount ? (
          <FormFeedback tone="danger">{t(m.ownAccount)}</FormFeedback>
        ) : null}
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

  function toggle() {
    if (status.enabled) void imessage.set({ enabled: false });
    else if (status.handles.length === 0) setIntroOpen(true);
    else void imessage.set({ enabled: true });
  }

  return (
    <div className="flex flex-col gap-4">
      <ChannelCard
        channel="imessage"
        dimmed={!status.enabled}
        enabled={status.enabled}
        notice={notice}
        onToggle={toggle}
        statusLabel={statusMeta.label}
        statusPending={statusMeta.pending}
        statusTone={statusMeta.tone}
        subtitle={status.enabled ? account : undefined}
        switchDisabled={imessage.pending}
        switchLabel={t(m.useIMessage)}
        title={t(m.label)}
      />

      {status.enabled && !setUp ? <SetupSteps steps={steps} /> : null}

      {status.enabled && setUp && status.handles.length === 0 ? (
        account ? (
          <PairingPanel
            account={account}
            imessage={imessage}
            onAddManually={() => setHandlesOpen(true)}
            pairing={status.pairing}
          />
        ) : (
          <Button
            className="self-start"
            onClick={() => setHandlesOpen(true)}
            size="compact"
            tone="subtle"
          >
            {t(m.addManually)}
          </Button>
        )
      ) : null}

      {status.enabled && status.handles.length > 0 ? (
        <section className="rounded-2xl bg-card shadow-outline">
          <ChannelRow
            action={
              <Button
                onClick={() => setHandlesOpen(true)}
                size="compact"
                tone="subtle"
              >
                {t(m.manage)}
              </Button>
            }
            description={status.handles.join(" · ")}
            title={t(m.handlesLabel)}
          />
        </section>
      ) : null}

      {introOpen ? (
        <IMessageIntroDialog
          onCancel={() => setIntroOpen(false)}
          onContinue={() => {
            setIntroOpen(false);
            void imessage.set({ enabled: true });
          }}
        />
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
          <div className="rounded-xl bg-muted/50 py-1">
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
