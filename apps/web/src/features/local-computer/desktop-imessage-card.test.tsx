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

  it("explains the Apple ID before turning iMessage on", async () => {
    const { api } = install();
    render(<DesktopIMessageCard />);
    const toggle = await screen.findByRole("switch", { name: "Use iMessage" });
    fireEvent.click(toggle);
    expect(api.set).not.toHaveBeenCalled();
    expect(
      screen.getByRole("dialog", { name: "Give Another Me its own Apple ID" }),
    ).toHaveTextContent("This Mac stops receiving your own iMessages.");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(api.set).not.toHaveBeenCalled();

    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(api.set).toHaveBeenCalledWith({ enabled: true });
    await vi.waitFor(() => expect(toggle).toBeChecked());
  });

  it("offers only the next setup step", async () => {
    const { api, push } = install({
      enabled: true,
      runtime: "failed",
      runtimeError: "checksum_mismatch",
    });
    render(<DesktopIMessageCard />);
    const steps = await screen.findByRole("list", { name: "Setup" });
    expect(steps).toHaveTextContent("Download damaged. Retry.");
    expect(screen.queryByRole("button", { name: "Open Settings" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(api.act).toHaveBeenCalledWith("retry_install");

    act(() => push({ ...STATUS, enabled: true, runtime: "ready" }));
    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    expect(api.act).toHaveBeenCalledWith("open_full_disk_settings");

    act(() =>
      push({
        ...STATUS,
        enabled: true,
        runtime: "ready",
        fullDisk: "granted",
        messagesAutomation: "denied",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    expect(api.act).toHaveBeenCalledWith("open_automation_settings");
  });

  it("pairs a phone with a QR code once setup is done", async () => {
    const ready = {
      enabled: true,
      runtime: "ready" as const,
      fullDisk: "granted" as const,
      messagesAutomation: "granted" as const,
      iMessageSignedIn: "yes" as const,
      iMessageAccount: "anotherme@icloud.com",
    };
    const { api, push } = install(ready);
    render(<DesktopIMessageCard />);
    await vi.waitFor(() =>
      expect(api.act).toHaveBeenCalledWith("start_pairing"),
    );
    expect(screen.queryByRole("list", { name: "Setup" })).toBeNull();

    act(() =>
      push({
        ...STATUS,
        ...ready,
        pairing: { code: "4821", expiresAt: "2026-12-02T10:00:00Z" },
      }),
    );
    expect(
      screen.getByRole("img", { name: "QR code to message Another Me" }),
    ).toBeVisible();

    // An expired code turns the QR into a refresh button.
    act(() => push({ ...STATUS, ...ready }));
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(api.act).toHaveBeenLastCalledWith("start_pairing");

    act(() =>
      push({
        ...STATUS,
        ...ready,
        handles: ["+14155550100"],
        bridge: "running",
      }),
    );
    expect(screen.getByText("+14155550100")).toBeVisible();
    expect(
      screen.queryByRole("img", { name: "QR code to message Another Me" }),
    ).toBeNull();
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
    expect(screen.getByText("bot@icloud.com")).toBeVisible();
    expect(screen.queryByRole("list", { name: "Setup" })).toBeNull();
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
