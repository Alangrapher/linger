import {
  ArrowLeft01Icon,
  InformationCircleIcon,
} from "@hugeicons/core-free-icons";
import { useSearchParams } from "react-router";

import { Icon } from "@/components/ui/icon";
import { Hint } from "@/features/local-computer/computer-hint";
import { useDesktopIMessage } from "@/features/local-computer/desktop-imessage";
import {
  DesktopIMessageDetail,
  iMessageStatusMeta,
} from "@/features/local-computer/desktop-imessage-card";
import { desktopIMessageMessages } from "@/features/local-computer/desktop-imessage.messages";
import { useT } from "@/i18n/use-translation";

import { ChannelDirectoryRow } from "./channel-card";
import { channelsMessages } from "./channels.messages";

/** Settings › Channels: the messaging channels Another Me chats in, with a detail view each. */
export function ChannelsSettingsPage() {
  const t = useT();
  const [searchParams, setSearchParams] = useSearchParams();
  const imessage = useDesktopIMessage();
  const status = imessage?.status;
  const statusMeta = status ? iMessageStatusMeta(status, t) : undefined;
  const detail = searchParams.get("channel") === "imessage" && status;

  function show(channel: "imessage" | null) {
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      if (channel) next.set("channel", channel);
      else next.delete("channel");
      return next;
    });
  }

  return (
    <main className="mx-auto flex min-h-0 w-full max-w-(--app-settings-width) flex-col pb-10">
      <header className="space-y-1.5">
        {detail ? (
          <button
            className="-ml-2 inline-flex h-7 items-center gap-1 rounded-lg px-2 text-xs font-medium text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
            onClick={() => show(null)}
            type="button"
          >
            <Icon icon={ArrowLeft01Icon} size={14} />
            {t(channelsMessages.title)}
          </button>
        ) : null}
        <div className="flex items-center gap-2">
          <h1 className="text-2xl text-foreground">
            {detail
              ? t(desktopIMessageMessages.label)
              : t(channelsMessages.title)}
          </h1>
          {!detail ? (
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
        {detail && imessage ? (
          <DesktopIMessageDetail imessage={imessage} status={detail} />
        ) : status && statusMeta ? (
          <ul
            aria-label={t(channelsMessages.title)}
            className="overflow-hidden rounded-2xl bg-card shadow-outline"
          >
            <li>
              <ChannelDirectoryRow
                channel="imessage"
                dimmed={!status.enabled}
                inactiveLabel={t(desktopIMessageMessages.statusOff)}
                onSelect={() => show("imessage")}
                statusLabel={statusMeta.label}
                statusPending={statusMeta.pending}
                statusTone={statusMeta.tone}
                subtitle={status.enabled ? status.iMessageAccount : undefined}
                title={t(desktopIMessageMessages.label)}
              />
            </li>
          </ul>
        ) : null}
      </div>
    </main>
  );
}
