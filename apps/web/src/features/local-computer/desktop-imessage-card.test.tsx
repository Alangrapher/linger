import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DesktopIMessageCard } from "./desktop-imessage-card";
import type {
  DesktopIMessageApi,
  DesktopIMessageStatus,
} from "./desktop-imessage";

const STATUS: DesktopIMessageStatus = {
  enabled: false,
  handles: [],
  runtime: "missing",
  fullDisk: "denied",
  messagesAutomation: "unknown",
  iMessageSignedIn: "unknown",
  ready: false,
  bridge: "stopped",
};

function install(status: Partial<DesktopIMessageStatus> = {}) {
  let push: (next: DesktopIMessageStatus) => void = () => {};
  const current = { ...STATUS, ...status };
  const api = {
    getStatus: vi.fn(async () => current),
    onStatus: vi.fn((callback: (next: DesktopIMessageStatus) => void) => {
      push = callback;
      return () => {};
    }),
    set: vi.fn(async (patch: { enabled?: boolean; handles?: string[] }) => ({
      ok: true as const,
      status: { ...current, ...patch },
    })),
    act: vi.fn(async () => current),
  } satisfies DesktopIMessageApi;
  (window as { lingerDesktop?: unknown }).lingerDesktop = { imessage: api };
  return { api, push: (next: DesktopIMessageStatus) => push(next) };
}

afterEach(() => {
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
});

describe("DesktopIMessageCard", () => {
  it("renders nothing without the desktop iMessage API", () => {
    (window as { lingerDesktop?: unknown }).lingerDesktop = {};
    const { container } = render(<DesktopIMessageCard />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows incomplete setup rows and triggers each action", async () => {
    const { api } = install({
      enabled: true,
      runtime: "failed",
      runtimeError: "checksum_mismatch",
    });
    render(<DesktopIMessageCard />);
    expect(await screen.findByText("Messages on this Mac")).toBeInTheDocument();
    expect(screen.getByText("Download damaged. Retry.")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(api.act).toHaveBeenCalledWith("retry_install");

    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    expect(api.act).toHaveBeenCalledWith("open_full_disk_settings");

    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(api.act).toHaveBeenCalledWith("request_automation");
  });

  it("follows pushed status and offers settings once automation is denied", async () => {
    const { api, push } = install({ enabled: true });
    render(<DesktopIMessageCard />);
    await screen.findByText("Control Messages");
    act(() =>
      push({
        ...STATUS,
        enabled: true,
        runtime: "installing",
        fullDisk: "granted",
        messagesAutomation: "denied",
        iMessageSignedIn: "no",
      }),
    );
    expect(screen.getByText("Installing…")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    expect(api.act).toHaveBeenCalledWith("open_automation_settings");
    expect(
      screen.getByText("Sign in to iMessage in the Messages app."),
    ).toBeVisible();
  });

  it("turns iMessage on through the desktop API and reveals setup and handles rows", async () => {
    const { api } = install();
    render(<DesktopIMessageCard />);
    const toggle = await screen.findByRole("switch", { name: "Use iMessage" });
    expect(toggle).not.toBeChecked();
    expect(screen.queryByRole("button", { name: "Manage" })).toBeNull();
    fireEvent.click(toggle);
    expect(api.set).toHaveBeenCalledWith({ enabled: true });
    await vi.waitFor(() => expect(toggle).toBeChecked());
    expect(screen.getByRole("button", { name: "Open Settings" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Manage" })).toBeVisible();
  });

  it("manages handles in a dialog without a redundant footer button", async () => {
    const { api } = install({
      enabled: true,
      handles: ["me@icloud.com", "other@example.com"],
    });
    api.set.mockResolvedValueOnce({
      ok: false,
      code: "invalid_handle",
      message:
        '"12345" is not a phone number with country code (+...) or an email address.',
    } as never);
    render(<DesktopIMessageCard />);

    expect(
      await screen.findByText("me@icloud.com · other@example.com"),
    ).toBeVisible();
    expect(screen.queryByRole("textbox")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Manage" }));
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();

    const removeBtn = screen.getByRole("button", {
      name: "Remove me@icloud.com",
    });
    expect(removeBtn).toHaveAttribute("data-voice-risk", "never");

    fireEvent.change(
      screen.getByRole("textbox", { name: "Phone number or email" }),
      { target: { value: "12345" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(api.set).toHaveBeenCalledWith({
      handles: ["me@icloud.com", "other@example.com", "12345"],
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Enter a phone number with country code",
    );

    fireEvent.click(removeBtn);
    expect(api.set).toHaveBeenCalledWith({ handles: ["other@example.com"] });
  });

  it("says whether the bridge is connected", async () => {
    const { push } = install({ enabled: true });
    render(<DesktopIMessageCard />);
    expect(await screen.findByText("Setup needed")).toBeVisible();
    act(() => push({ ...STATUS, enabled: true, bridge: "signed_out" }));
    expect(
      screen.getByText("Sign in to Linger to use iMessage."),
    ).toBeVisible();
    act(() => push({ ...STATUS, enabled: true, bridge: "no_another_me" }));
    expect(
      screen.getByText("Set up Another Me to use iMessage."),
    ).toBeVisible();
    act(() => push({ ...STATUS, enabled: true, bridge: "other_account" }));
    expect(
      screen.getByText(
        "Signed in to another account. Toggle iMessage off and on to switch.",
      ),
    ).toBeVisible();
    act(() =>
      push({
        ...STATUS,
        enabled: true,
        runtime: "ready",
        fullDisk: "granted",
        messagesAutomation: "granted",
        iMessageSignedIn: "yes",
        iMessageAccount: "bot@icloud.com",
        ready: true,
        bridge: "running",
      }),
    );
    expect(screen.getByText("Connected")).toBeVisible();
    expect(screen.getByText("Installed")).toBeVisible();
    expect(screen.getAllByText("Allowed")).toHaveLength(2);
    expect(screen.getByText("Signed in")).toBeVisible();
    expect(screen.getAllByText("bot@icloud.com")).toHaveLength(2);
  });

  it("checks again when the window regains focus", async () => {
    const { api } = install();
    render(<DesktopIMessageCard />);
    await screen.findByRole("switch", { name: "Use iMessage" });
    expect(api.getStatus).toHaveBeenCalledTimes(1);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(api.getStatus).toHaveBeenCalledTimes(2);
  });
});
