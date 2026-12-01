import {
  ArrowLeft01Icon,
  Delete02Icon,
  InformationCircleIcon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useSearchParams } from "react-router";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Spinner } from "@/components/ui/spinner";
import { Hint } from "@/features/local-computer/computer-hint";
import { useDesktopIMessage } from "@/features/local-computer/desktop-imessage";
import {
  DesktopIMessageDetail,
  iMessageStatusMeta,
} from "@/features/local-computer/desktop-imessage-card";
import { desktopIMessageMessages } from "@/features/local-computer/desktop-imessage.messages";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";

import {
  ChannelCard,
  ChannelDirectoryRow,
  ChannelRow,
  type ChannelStatusTone,
} from "./channel-card";
import { channelsMessages } from "./channels.messages";
import { encodeQrMatrix } from "./qr-code";

type IMChannelBinding = components["schemas"]["IMChannelBinding"];
type IMChannelListResponse = components["schemas"]["IMChannelListResponse"];
type IMChannelPairingSession = components["schemas"]["IMChannelPairingSession"];

const CHANNELS_QUERY_KEY = ["teamhub", "im-channels"] as const;
const PAIRING_POLL_INTERVAL_MS = 1_500;

interface WeChatStatusMeta {
  label?: string;
  pending?: boolean;
  tone: ChannelStatusTone;
  needsReconnect: boolean;
}

function statusMeta(
  binding: IMChannelBinding | undefined,
  t: ReturnType<typeof useT>,
): WeChatStatusMeta {
  if (!binding) {
    return { tone: "neutral", needsReconnect: false };
  }
  if (!binding.enabled) {
    return {
      label: t(channelsMessages.statusDisconnected),
      tone: "neutral",
      needsReconnect: false,
    };
  }
  switch (binding.runtime_status) {
    case "connected":
      return {
        label: t(channelsMessages.statusConnected),
        tone: "success",
        needsReconnect: false,
      };
    case "starting":
      return {
        label: t(channelsMessages.statusStarting),
        pending: true,
        tone: "info",
        needsReconnect: false,
      };
    case "cooldown":
      return {
        label: t(channelsMessages.statusCooldown),
        tone: "warning",
        needsReconnect: false,
      };
    case "conflict":
      return {
        label: t(channelsMessages.statusConflict),
        tone: "danger",
        needsReconnect: true,
      };
    case "auth_expired":
      return {
        label: t(channelsMessages.statusAuthExpired),
        tone: "danger",
        needsReconnect: true,
      };
    case "disconnected":
      return {
        label: t(channelsMessages.statusDisconnected),
        tone: "neutral",
        needsReconnect: false,
      };
    case "error":
      return {
        label: t(channelsMessages.statusError),
        tone: "danger",
        needsReconnect: true,
      };
  }
}

function bindingErrorHint(
  binding: IMChannelBinding | undefined,
  t: ReturnType<typeof useT>,
): string | undefined {
  if (!binding || !binding.enabled) return undefined;
  switch (binding.runtime_error_code) {
    case "WECHAT_SESSION_COOLDOWN":
      return t(channelsMessages.errorCooldown);
    case "WECHAT_CONFLICT":
      return t(channelsMessages.errorConflict);
    case "NO_ANOTHER_ME":
      return t(channelsMessages.errorNoAnotherMe);
    default:
      return binding.runtime_status === "error" ||
        binding.runtime_status === "auth_expired"
        ? t(channelsMessages.errorGeneric)
        : undefined;
  }
}

function QrCodeGraphic({ value, label }: { value: string; label: string }) {
  const matrix = useMemo(() => encodeQrMatrix(value), [value]);
  const pathData = useMemo(() => {
    if (!matrix) return "";
    const parts: string[] = [];
    for (let r = 0; r < matrix.size; r += 1) {
      for (let c = 0; c < matrix.size; c += 1) {
        if (matrix.modules[r * matrix.size + c]) {
          parts.push(`M${String(c)},${String(r)}h1v1h-1z`);
        }
      }
    }
    return parts.join("");
  }, [matrix]);

  if (!matrix) return null;
  const pad = 4;
  const viewBox = `${String(-pad)} ${String(-pad)} ${String(matrix.size + pad * 2)} ${String(matrix.size + pad * 2)}`;

  return (
    <svg
      aria-label={label}
      className="h-52 w-52 rounded-xl border border-border bg-white p-2"
      role="img"
      shapeRendering="crispEdges"
      viewBox={viewBox}
    >
      <rect
        fill="#ffffff"
        height={matrix.size + pad * 2}
        width={matrix.size + pad * 2}
        x={-pad}
        y={-pad}
      />
      <path d={pathData} fill="#111111" />
    </svg>
  );
}

function WeChatPairingDialog({
  onClose,
  onConnected,
}: {
  onClose: () => void;
  onConnected: () => void;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const [session, setSession] = useState<IMChannelPairingSession | undefined>();
  const [starting, setStarting] = useState(true);
  const [error, setError] = useState(false);
  const [verifyCode, setVerifyCode] = useState("");
  const [verifying, setVerifying] = useState(false);
  const [copied, setCopied] = useState(false);
  const [attempt, setAttempt] = useState(0);

  // Start (or restart) a WeChat QR pairing session when the dialog opens or refreshes.
  useEffect(() => {
    let active = true;
    setStarting(true);
    setError(false);
    setSession(undefined);
    setVerifyCode("");
    void teamHubData(
      client.api.POST("/v0/channels/{provider}/pairings", {
        params: { path: { provider: "wechat" } },
        body: { force: attempt > 0 },
      }),
    )
      .then((next) => {
        if (!active) return;
        setSession(next);
        setStarting(false);
      })
      .catch(() => {
        if (!active) return;
        setError(true);
        setStarting(false);
      });
    return () => {
      active = false;
    };
  }, [attempt, client.api]);

  const pairingId = session?.pairing_id;
  const pairingStatus = session?.status;
  const shouldPoll =
    Boolean(pairingId) &&
    (pairingStatus === "waiting_scan" || pairingStatus === "scanned");

  // Poll TeamHub for scan confirmation while waiting on the user's phone.
  useEffect(() => {
    if (!shouldPoll || !pairingId) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const poll = async () => {
      try {
        const next = await teamHubData(
          client.api.GET("/v0/channels/pairings/{pairingId}", {
            params: { path: { pairingId } },
          }),
        );
        if (!active) return;
        setSession(next);
        if (
          next.status === "confirmed" ||
          next.status === "already_connected"
        ) {
          onConnected();
          return;
        }
        if (next.status === "waiting_scan" || next.status === "scanned") {
          timer = setTimeout(() => void poll(), PAIRING_POLL_INTERVAL_MS);
        }
      } catch {
        if (!active) return;
        timer = setTimeout(() => void poll(), PAIRING_POLL_INTERVAL_MS * 2);
      }
    };

    timer = setTimeout(() => void poll(), PAIRING_POLL_INTERVAL_MS);
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [client.api, onConnected, pairingId, shouldPoll]);

  async function handleSubmitVerifyCode(event: FormEvent) {
    event.preventDefault();
    const trimmed = verifyCode.trim();
    if (!trimmed || !pairingId || verifying) return;
    setVerifying(true);
    setError(false);
    try {
      const next = await teamHubData(
        client.api.POST("/v0/channels/pairings/{pairingId}/verify-code", {
          params: { path: { pairingId } },
          body: { verify_code: trimmed },
        }),
      );
      setSession(next);
      setVerifyCode("");
      if (next.status === "confirmed" || next.status === "already_connected") {
        onConnected();
      }
    } catch {
      setError(true);
    } finally {
      setVerifying(false);
    }
  }

  function handleCopyLink() {
    if (!session?.qr_code_url) return;
    void writeClipboardText(session.qr_code_url)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2_000);
      })
      .catch(() => undefined);
  }

  const showRefresh =
    error ||
    pairingStatus === "expired" ||
    pairingStatus === "failed" ||
    pairingStatus === "verify_code_blocked";

  return (
    <ModalDialog
      closeOnBackdrop
      description={t(channelsMessages.pairingDescription)}
      footer={
        showRefresh ? (
          <Button
            className="px-3"
            onClick={() => setAttempt((n) => n + 1)}
            size="compact"
            tone="primary"
          >
            {t(channelsMessages.pairingRefresh)}
          </Button>
        ) : undefined
      }
      onClose={onClose}
      size="sm"
      title={t(channelsMessages.pairingTitle)}
    >
      <div className="flex flex-col items-center gap-4 px-5 pt-2 pb-5 text-center">
        {starting ? (
          <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
            <Spinner />
            <span>{t(channelsMessages.pairingStarting)}</span>
          </div>
        ) : null}

        {!starting && session?.qr_code_url && pairingStatus !== "confirmed" ? (
          <>
            <QrCodeGraphic
              label={t(channelsMessages.qrAlt)}
              value={session.qr_code_url}
            />
            <Button
              onClick={handleCopyLink}
              size="compact"
              tone="ghost"
              type="button"
            >
              {copied
                ? t(channelsMessages.pairingLinkCopied)
                : t(channelsMessages.pairingCopyLink)}
            </Button>
          </>
        ) : null}

        {pairingStatus === "waiting_scan" ? (
          <p className="text-sm text-muted-foreground">
            {t(channelsMessages.pairingWaitingScan)}
          </p>
        ) : null}

        {pairingStatus === "scanned" ? (
          <p className="text-sm text-foreground">
            {t(channelsMessages.pairingScanned)}
          </p>
        ) : null}

        {pairingStatus === "need_verify_code" ? (
          <form
            className="flex w-full max-w-xs flex-col gap-2"
            onSubmit={(event) => {
              void handleSubmitVerifyCode(event);
            }}
          >
            <label
              className="text-sm text-foreground"
              htmlFor="wechat-verify-code"
            >
              {t(channelsMessages.pairingNeedVerifyCode)}
            </label>
            <div className="flex gap-2">
              <input
                autoComplete="one-time-code"
                className="h-9 min-w-0 flex-1 rounded-lg border border-border bg-background px-3 text-sm text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                id="wechat-verify-code"
                onChange={(e) => setVerifyCode(e.target.value)}
                placeholder={t(channelsMessages.pairingVerifyPlaceholder)}
                value={verifyCode}
              />
              <Button
                className="px-3"
                disabled={verifying || !verifyCode.trim()}
                size="compact"
                tone="primary"
                type="submit"
              >
                {verifying
                  ? t(channelsMessages.pairingVerifySubmitting)
                  : t(channelsMessages.pairingVerifySubmit)}
              </Button>
            </div>
          </form>
        ) : null}

        {pairingStatus === "verify_code_blocked" ? (
          <p className="text-sm text-app-danger" role="alert">
            {t(channelsMessages.pairingVerifyBlocked)}
          </p>
        ) : null}

        {pairingStatus === "expired" ? (
          <p className="text-sm text-muted-foreground">
            {t(channelsMessages.pairingExpired)}
          </p>
        ) : null}

        {pairingStatus === "confirmed" ? (
          <p className="text-sm text-foreground">
            {t(channelsMessages.pairingConfirmed)}
          </p>
        ) : null}

        {pairingStatus === "already_connected" ? (
          <p className="text-sm text-foreground">
            {t(channelsMessages.pairingAlreadyConnected)}
          </p>
        ) : null}

        {error || pairingStatus === "failed" ? (
          <p className="text-sm text-app-danger" role="alert">
            {t(channelsMessages.pairingFailed)}
          </p>
        ) : null}
      </div>
    </ModalDialog>
  );
}

function WeChatDetail({
  actionError,
  available,
  binding,
  busy,
  disconnecting,
  loading,
  onConnect,
  onDisconnect,
  onToggle,
  status,
  statusError,
}: {
  actionError: boolean;
  available: boolean;
  binding: IMChannelBinding | undefined;
  busy: boolean;
  disconnecting: boolean;
  loading: boolean;
  onConnect: () => void;
  onDisconnect: () => void;
  onToggle: (enabled: boolean) => void;
  status: WeChatStatusMeta;
  statusError: string | undefined;
}) {
  const t = useT();
  const [copiedId, setCopiedId] = useState(false);
  const copyTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (copyTimer.current !== undefined) {
        window.clearTimeout(copyTimer.current);
      }
    };
  }, []);

  function handleCopyId(id: string) {
    void writeClipboardText(id)
      .then(() => {
        setCopiedId(true);
        window.clearTimeout(copyTimer.current);
        copyTimer.current = window.setTimeout(() => setCopiedId(false), 1_500);
      })
      .catch(() => undefined);
  }

  const notice =
    statusError || actionError ? (
      <div className="space-y-2">
        {statusError ? (
          <FormFeedback tone="danger">{statusError}</FormFeedback>
        ) : null}
        {actionError ? (
          <FormFeedback tone="danger">
            {t(channelsMessages.actionFailed)}
          </FormFeedback>
        ) : null}
      </div>
    ) : undefined;

  return (
    <div className="flex flex-col gap-4">
      <ChannelCard
        action={
          !binding ? (
            <Button
              className="px-3"
              disabled={!available || loading}
              onClick={onConnect}
              size="compact"
              tone="primary"
            >
              {t(channelsMessages.connect)}
            </Button>
          ) : undefined
        }
        channel="wechat"
        dimmed={!binding?.enabled}
        enabled={Boolean(binding?.enabled)}
        notice={notice}
        onToggle={binding ? () => onToggle(!binding.enabled) : undefined}
        statusLabel={status.label}
        statusPending={status.pending}
        statusTone={status.tone}
        subtitle={t(channelsMessages.wechatSubtitle)}
        switchDisabled={busy}
        switchLabel={t(channelsMessages.useWeChat)}
        title={t(channelsMessages.wechatName)}
      />

      {binding ? (
        <section className="divide-y divide-border/60 rounded-2xl bg-card shadow-outline">
          {binding.remote_user_id ? (
            <ChannelRow
              action={
                <Button
                  className="px-3"
                  onClick={() => handleCopyId(binding.remote_user_id!)}
                  size="compact"
                  tone="subtle"
                >
                  {copiedId
                    ? t(channelsMessages.pairingLinkCopied)
                    : t(channelsMessages.copyId)}
                </Button>
              }
              description={
                <span className="font-mono">{binding.remote_user_id}</span>
              }
              title={t(channelsMessages.accountId)}
            />
          ) : null}

          <ChannelRow
            action={
              <Button
                className="px-3"
                disabled={!available || busy}
                onClick={onConnect}
                size="compact"
                tone="subtle"
              >
                {t(channelsMessages.reconnectWeChat)}
              </Button>
            }
            description={t(channelsMessages.reconnectDescription)}
            title={t(channelsMessages.reconnectWeChat)}
          />

          <ChannelRow
            action={
              <Button
                className="border-transparent"
                data-voice-risk="never"
                disabled={busy}
                loading={disconnecting}
                onClick={onDisconnect}
                size="compact"
                tone="danger"
              >
                <Icon icon={Delete02Icon} size={13} />
                {disconnecting
                  ? t(channelsMessages.disconnecting)
                  : t(channelsMessages.disconnect)}
              </Button>
            }
            description={t(channelsMessages.disconnectDescription)}
            title={t(channelsMessages.disconnect)}
          />
        </section>
      ) : null}
    </div>
  );
}

/** Settings › Channels: directory of messaging channels with dedicated detail views. */
export function ChannelsSettingsPage() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const [pairingOpen, setPairingOpen] = useState(false);
  const [actionError, setActionError] = useState(false);
  const imessage = useDesktopIMessage();

  const channelsQuery = useQuery<IMChannelListResponse>({
    queryFn: () => teamHubData(client.api.GET("/v0/channels")),
    queryKey: CHANNELS_QUERY_KEY,
    retry: false,
  });

  const toggleMutation = useMutation({
    mutationFn: (enabled: boolean) =>
      teamHubData(
        client.api.PATCH("/v0/channels/{provider}", {
          params: { path: { provider: "wechat" } },
          body: { enabled },
        }),
      ),
    onMutate: () => setActionError(false),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: CHANNELS_QUERY_KEY });
    },
    onError: () => setActionError(true),
  });

  const disconnectMutation = useMutation({
    mutationFn: () =>
      teamHubDone(
        client.api.DELETE("/v0/channels/{provider}", {
          params: { path: { provider: "wechat" } },
        }),
      ),
    onMutate: () => setActionError(false),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: CHANNELS_QUERY_KEY });
    },
    onError: () => setActionError(true),
  });

  const data = channelsQuery.data;
  const wechatBinding = data?.bindings.find((b) => b.provider === "wechat");
  const wechatStatus = statusMeta(wechatBinding, t);
  const wechatError = bindingErrorHint(wechatBinding, t);
  const busy = toggleMutation.isPending || disconnectMutation.isPending;

  const imessageStatus = imessage?.status
    ? iMessageStatusMeta(imessage.status, t)
    : undefined;

  const requestedChannel = searchParams.get("channel");
  const activeChannel =
    requestedChannel === "wechat"
      ? "wechat"
      : requestedChannel === "imessage" && imessage?.status
        ? "imessage"
        : null;

  function selectChannel(channel: "imessage" | "wechat") {
    setActionError(false);
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      next.set("channel", channel);
      return next;
    });
  }

  function showDirectory() {
    setActionError(false);
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      next.delete("channel");
      return next;
    });
  }

  const pageTitle =
    activeChannel === "wechat"
      ? t(channelsMessages.wechatName)
      : activeChannel === "imessage"
        ? t(desktopIMessageMessages.label)
        : t(channelsMessages.title);

  return (
    <main className="mx-auto flex min-h-0 w-full max-w-(--app-settings-width) flex-col pb-10">
      <header className="space-y-1.5">
        {activeChannel ? (
          <button
            className="-ml-2 inline-flex h-7 items-center gap-1 rounded-lg px-2 text-xs font-medium text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
            onClick={showDirectory}
            type="button"
          >
            <Icon icon={ArrowLeft01Icon} size={14} />
            {t(channelsMessages.title)}
          </button>
        ) : null}
        <div className="flex items-center gap-2">
          <h1 className="text-2xl text-foreground">{pageTitle}</h1>
          {!activeChannel ? (
            <Hint
              align="start"
              className="rounded-full"
              focusable
              placement="bottom"
              text={t(channelsMessages.hint)}
            >
              <span className="inline-flex text-muted-foreground/55 transition-colors hover:text-muted-foreground">
                <Icon icon={InformationCircleIcon} size={15} />
              </span>
            </Hint>
          ) : null}
        </div>
      </header>

      <div className="mt-6 flex min-w-0 flex-col gap-4">
        {channelsQuery.isError && activeChannel !== "imessage" ? (
          <FormFeedback tone="danger">
            {t(channelsMessages.loadFailed)}
          </FormFeedback>
        ) : null}

        {data && !data.available && activeChannel !== "imessage" ? (
          <p className="rounded-2xl bg-card px-4 py-3 text-xs text-muted-foreground shadow-outline">
            {t(channelsMessages.unavailable)}
          </p>
        ) : null}

        {activeChannel === "wechat" ? (
          <WeChatDetail
            actionError={actionError}
            available={Boolean(data?.available)}
            binding={wechatBinding}
            busy={busy}
            disconnecting={disconnectMutation.isPending}
            loading={channelsQuery.isPending}
            onConnect={() => setPairingOpen(true)}
            onDisconnect={() => disconnectMutation.mutate()}
            onToggle={(enabled) => toggleMutation.mutate(enabled)}
            status={wechatStatus}
            statusError={wechatError}
          />
        ) : activeChannel === "imessage" && imessage?.status ? (
          <DesktopIMessageDetail imessage={imessage} status={imessage.status} />
        ) : (
          <ul
            aria-label={t(channelsMessages.title)}
            className="divide-y divide-border/60 overflow-hidden rounded-2xl bg-card shadow-outline"
          >
            <li>
              <ChannelDirectoryRow
                channel="wechat"
                dimmed={!wechatBinding?.enabled}
                inactiveLabel={t(channelsMessages.statusNotConnected)}
                onSelect={() => selectChannel("wechat")}
                statusLabel={wechatStatus.label}
                statusPending={wechatStatus.pending}
                statusTone={wechatStatus.tone}
                subtitle={t(channelsMessages.wechatSubtitle)}
                title={t(channelsMessages.wechatName)}
              />
            </li>

            {imessage?.status && imessageStatus ? (
              <li>
                <ChannelDirectoryRow
                  channel="imessage"
                  dimmed={!imessage.status.enabled}
                  inactiveLabel={t(desktopIMessageMessages.statusOff)}
                  onSelect={() => selectChannel("imessage")}
                  statusLabel={imessageStatus.label}
                  statusPending={imessageStatus.pending}
                  statusTone={imessageStatus.tone}
                  subtitle={
                    imessage.status.enabled && imessage.status.iMessageAccount
                      ? imessage.status.iMessageAccount
                      : t(desktopIMessageMessages.subtitle)
                  }
                  title={t(desktopIMessageMessages.label)}
                />
              </li>
            ) : null}
          </ul>
        )}
      </div>

      {pairingOpen ? (
        <WeChatPairingDialog
          onClose={() => setPairingOpen(false)}
          onConnected={() => {
            void queryClient.invalidateQueries({
              queryKey: CHANNELS_QUERY_KEY,
            });
          }}
        />
      ) : null}
    </main>
  );
}
