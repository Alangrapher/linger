import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";

import { ChannelsSettingsPage } from "./channels-settings-page";

function renderPage(
  api: Record<string, ReturnType<typeof vi.fn>>,
  initialEntry = "/settings/channels",
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const runtime = {
    client: { api },
  } as unknown as TeamHubRuntime;
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ChannelsSettingsPage />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe("ChannelsSettingsPage", () => {
  it("lists desktop iMessage and opens its dedicated detail page on macOS desktop builds", async () => {
    const win = window as unknown as { lingerDesktop?: unknown };
    const previous = win.lingerDesktop;
    win.lingerDesktop = {
      imessage: {
        getStatus: vi.fn(async () => ({
          enabled: true,
          handles: ["me@icloud.com"],
          runtime: "ready",
          fullDisk: "granted",
          messagesAutomation: "granted",
          iMessageSignedIn: "yes",
          iMessageAccount: "mac@icloud.com",
          ready: true,
          bridge: "running",
        })),
        onStatus: vi.fn(() => () => {}),
        set: vi.fn(),
        act: vi.fn(),
      },
    };
    const api = {
      GET: vi.fn(async () => ({
        data: {
          available: true,
          supported_providers: ["wechat"],
          bindings: [],
        },
      })),
      POST: vi.fn(),
      PATCH: vi.fn(),
      DELETE: vi.fn(),
    };
    try {
      renderPage(api);
      const imessageRow = await screen.findByRole("button", {
        name: /iMessage/,
      });
      expect(screen.getByText("mac@icloud.com")).toBeInTheDocument();
      fireEvent.click(imessageRow);
      expect(
        await screen.findByRole("switch", { name: "Use iMessage" }),
      ).toBeChecked();
      expect(screen.getByText("me@icloud.com")).toBeInTheDocument();
    } finally {
      win.lingerDesktop = previous;
    }
  });
});
