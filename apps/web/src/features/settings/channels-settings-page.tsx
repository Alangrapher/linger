import { useDesktopIMessage } from "@/features/local-computer/desktop-imessage";
import { DesktopIMessageDetail } from "@/features/local-computer/desktop-imessage-card";
import { desktopIMessageMessages } from "@/features/local-computer/desktop-imessage.messages";
import { useT } from "@/i18n/use-translation";

/** Settings › iMessage: chatting with Another Me from Messages on this Mac. */
export function ChannelsSettingsPage() {
  const t = useT();
  const imessage = useDesktopIMessage();
  const status = imessage?.status;
  return (
    <main className="mx-auto flex min-h-0 w-full max-w-(--app-settings-width) flex-col pb-10">
      <h1 className="text-2xl text-foreground">
        {t(desktopIMessageMessages.label)}
      </h1>
      {imessage && status ? (
        <div className="mt-6">
          <DesktopIMessageDetail imessage={imessage} status={status} />
        </div>
      ) : null}
    </main>
  );
}
