import { describe, expect, it } from "vitest";

import { isTeamHubMessageDelivery } from "./teamhub-command";

describe("TeamHub message delivery", () => {
  it.each(["send", "reply", "direct", "card", "sequence", "emoji", "ask-user"])(
    "recognizes message %s",
    (operation) => {
      expect(isTeamHubMessageDelivery(["teamhub", "message", operation])).toBe(
        true,
      );
    },
  );

  it.each([
    "cd /workspace && teamhub message send --content Done",
    "cd /workspace;teamhub message card",
    "printf '%s' 'Reply' | teamhub message send --file -",
    "/bin/bash -lc 'teamhub message send --content Done'",
    "& 'C:\\Program Files\\TeamHub\\teamhub.exe' message direct",
    "@'\r\nA | B\r\n'@ | teamhub.cmd message send --file -",
  ])("recognizes the invoked executable in %s", (command) => {
    expect(isTeamHubMessageDelivery(command)).toBe(true);
  });

  it.each([
    "teamhub message send --help",
    "teamhub message card --schema",
    "teamhub message read --json",
    "teamhub task send",
    "echo teamhub message send",
    "echo 'example | teamhub message send'",
    "printf '%s' '|' teamhub message send",
    "cat notes # | teamhub message send",
    "other-teamhub message send",
  ])("keeps %s muted", (command) => {
    expect(isTeamHubMessageDelivery(command)).toBe(false);
  });

  it("preserves argv boundaries in shell wrappers and ordinary arguments", () => {
    expect(
      isTeamHubMessageDelivery(["/bin/zsh", "-lc", "teamhub message card"]),
    ).toBe(true);
    expect(
      isTeamHubMessageDelivery(["echo", "|", "teamhub", "message", "send"]),
    ).toBe(false);
    expect(isTeamHubMessageDelivery(["teamhub", "message send"])).toBe(false);
  });
});
