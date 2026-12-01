import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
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
  it("lists WeChat in the directory, opens its detail page, and handles QR pairing", async () => {
    const api = {
      GET: vi.fn(async (path: string) => {
        if (path === "/v0/channels") {
          return {
            data: {
              available: true,
              supported_providers: ["wechat"],
              bindings: [],
            },
          };
        }
        return {
          data: {
            pairing_id: "wxp_1",
            provider: "wechat",
            status: "need_verify_code",
            qr_code_url: "https://liteapp.weixin.qq.com/qr/1",
          },
        };
      }),
      POST: vi.fn(async (path: string) => {
        if (path === "/v0/channels/{provider}/pairings") {
          return {
            data: {
              pairing_id: "wxp_1",
              provider: "wechat",
              status: "need_verify_code",
              qr_code_url: "https://liteapp.weixin.qq.com/qr/1",
            },
          };
        }
        return {
          data: {
            pairing_id: "wxp_1",
            provider: "wechat",
            status: "confirmed",
          },
        };
      }),
      PATCH: vi.fn(),
      DELETE: vi.fn(),
    };

    renderPage(api);

    // Directory shows WeChat cleanly without inline controls.
    expect(await screen.findByText("Not connected")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /WeChat/ }));

    const connectBtn = await screen.findByRole("button", { name: "Connect" });
    await waitFor(() => expect(connectBtn).not.toBeDisabled());
    expect(screen.queryByRole("switch", { name: "Use WeChat" })).toBeNull();
    fireEvent.click(connectBtn);

    expect(
      await screen.findByRole("img", { name: "WeChat pairing QR code" }),
    ).toBeInTheDocument();

    const codeInput = await screen.findByPlaceholderText("Verification code");
    fireEvent.change(codeInput, { target: { value: "4829" } });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));

    expect(await screen.findByText("WeChat connected.")).toBeInTheDocument();
  });

  it("opens connected WeChat detail page, pauses, disconnects, and navigates back", async () => {
    const api = {
      GET: vi.fn(async () => ({
        data: {
          available: true,
          supported_providers: ["wechat"],
          bindings: [
            {
              id: "imc_1",
              provider: "wechat",
              enabled: true,
              remote_user_id: "user_1@im.wechat",
              runtime_status: "connected",
              created_at: "2026-11-24T00:00:00Z",
              updated_at: "2026-11-24T00:00:00Z",
            },
          ],
        },
      })),
      POST: vi.fn(),
      PATCH: vi.fn(async () => ({ data: {} })),
      DELETE: vi.fn(async () => ({})),
    };

    renderPage(api);

    expect(await screen.findByText("Connected")).toBeInTheDocument();
    expect(screen.queryByText("user_1@im.wechat")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /WeChat/ }));

    expect(screen.getByText("Account ID")).toBeInTheDocument();
    expect(screen.getByText("user_1@im.wechat")).toBeInTheDocument();

    const wechatSwitch = screen.getByRole("switch", { name: "Use WeChat" });
    expect(wechatSwitch).toBeChecked();
    fireEvent.click(wechatSwitch);
    await waitFor(() =>
      expect(api.PATCH).toHaveBeenCalledWith("/v0/channels/{provider}", {
        params: { path: { provider: "wechat" } },
        body: { enabled: false },
      }),
    );

    const disconnectBtn = screen.getByRole("button", { name: "Disconnect" });
    expect(disconnectBtn).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(disconnectBtn);
    await waitFor(() =>
      expect(api.DELETE).toHaveBeenCalledWith("/v0/channels/{provider}", {
        params: { path: { provider: "wechat" } },
      }),
    );

    // Back button returns to the Channels directory.
    fireEvent.click(screen.getByRole("button", { name: "Channels" }));
    expect(screen.getByRole("list", { name: "Channels" })).toBeInTheDocument();
  });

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
