import { ArrowRight01Icon } from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";

import { Icon } from "@/components/ui/icon";
import { ChannelBrandIcon } from "@/features/rooms/channel-icon";
import { cn } from "@/lib/cn";

export type ChannelStatusTone =
  | "danger"
  | "info"
  | "neutral"
  | "success"
  | "warning";

/** Clickable directory row on Settings › Channels; selecting opens the channel's detail page. */
export function ChannelDirectoryRow({
  channel,
  dimmed = false,
  inactiveLabel,
  onSelect,
  statusLabel,
  statusPending = false,
  statusTone = "neutral",
  subtitle,
  title,
}: {
  channel: string;
  dimmed?: boolean;
  /** Quiet muted text shown when the channel is off or not yet connected. */
  inactiveLabel?: string;
  onSelect: () => void;
  statusLabel?: string;
  statusPending?: boolean;
  statusTone?: ChannelStatusTone;
  subtitle?: ReactNode;
  title: string;
}) {
  return (
    <button
      className="group/row flex min-h-16 w-full items-center gap-3.5 px-4 py-3.5 text-left transition-colors duration-150 hover:bg-muted/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none"
      onClick={onSelect}
      type="button"
    >
      <span
        className={cn(
          "shrink-0 transition-opacity duration-150 motion-reduce:transition-none",
          dimmed && "opacity-65",
        )}
      >
        <ChannelBrandIcon channel={channel} size={36} />
      </span>

      <span className="min-w-0 flex-1">
        <span className="block truncate text-[15px] font-medium text-foreground">
          {title}
        </span>
        {subtitle ? (
          <span className="mt-0.5 block truncate text-xs text-muted-foreground">
            {subtitle}
          </span>
        ) : null}
      </span>

      <span className="flex shrink-0 items-center gap-2.5">
        {statusLabel ? (
          <ChannelStatusBadge
            label={statusLabel}
            pending={statusPending}
            tone={statusTone}
          />
        ) : inactiveLabel ? (
          <span className="text-xs text-muted-foreground">{inactiveLabel}</span>
        ) : null}
        <Icon
          className="shrink-0 text-muted-foreground/45 transition-transform duration-150 group-hover/row:translate-x-0.5 group-hover/row:text-muted-foreground motion-reduce:transition-none"
          icon={ArrowRight01Icon}
          size={15}
        />
      </span>
    </button>
  );
}

export function ChannelStatusBadge({
  label,
  pending = false,
  tone = "neutral",
}: {
  label: string;
  pending?: boolean;
  tone?: ChannelStatusTone;
}) {
  return (
    <span
      className={cn(
        "inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium",
        tone === "success"
          ? "bg-[var(--app-status-success-surface)] text-app-success"
          : tone === "warning"
            ? "bg-[var(--app-status-warning-surface)] text-app-warning"
            : tone === "danger"
              ? "bg-[var(--app-status-danger-surface)] text-app-danger"
              : "bg-muted text-muted-foreground",
      )}
      role="status"
    >
      {pending ? (
        <span className="town-shimmer-text">{label}</span>
      ) : (
        <>
          <span
            aria-hidden
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              tone === "success"
                ? "bg-app-success"
                : tone === "warning"
                  ? "bg-app-warning"
                  : tone === "danger"
                    ? "bg-destructive"
                    : "bg-muted-foreground/50",
            )}
          />
          {label}
        </>
      )}
    </span>
  );
}
