import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { ConfigStore, openConfig } from "./config.js";
import { tempDirectory } from "./test-support.js";

const SAVED = {
  serverUrl: "http://127.0.0.1:3000",
  computerId: "computer-1",
  workspaceGrants: [],
};

const configFile = (text?: string): string => {
  const file = path.join(tempDirectory(), "config.json");
  if (text !== undefined) writeFileSync(file, text);
  return file;
};

const log = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

describe("ConfigStore", () => {
  it("starts from defaults when there is no file", () => {
    const config = new ConfigStore(configFile());
    expect(config.unreadable()).toBeUndefined();
    expect(config.get().computerId).toBeUndefined();
  });

  it("reads a file saved with a UTF-8 byte order mark", () => {
    const config = new ConfigStore(
      configFile(`\uFEFF${JSON.stringify(SAVED, null, 2)}\r\n`),
    );
    expect(config.unreadable()).toBeUndefined();
    expect(config.get()).toMatchObject(SAVED);
  });

  it.each([
    ["not JSON", "{ computerId: "],
    ["not an object", "[]"],
    ["null", "null"],
    ["the wrong shape", JSON.stringify({ ...SAVED, workspaceGrants: "x" })],
  ])("reports a file that is %s and never writes over it", (_, text) => {
    const file = configFile(text);
    const config = new ConfigStore(file);
    expect(config.unreadable()).toEqual({ file, reason: expect.any(String) });
    expect(config.unreadable()!.reason).not.toBe("");
    expect(config.get().computerId).toBeUndefined();
    config.update({
      language: "en",
      window: { x: 0, y: 0, width: 9, height: 9 },
    });
    expect(readFileSync(file, "utf8")).toBe(text);
    expect(readdirSync(path.dirname(file))).toEqual(["config.json"]);
  });

  it("names the field of the wrong shape", () => {
    const config = new ConfigStore(
      configFile(JSON.stringify({ ...SAVED, workspaceGrants: "x" })),
    );
    expect(config.unreadable()?.reason).toMatch(/^workspaceGrants: /);
  });

  it("reports a file it may not read", () => {
    // A folder in its place fails the read the way a denied file does on
    // every platform (EISDIR rather than EACCES).
    const file = configFile();
    mkdirSync(file);
    const config = new ConfigStore(file);
    expect(config.unreadable()?.file).toBe(file);
    config.update({ language: "en" });
    expect(readdirSync(path.dirname(file))).toEqual(["config.json"]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports a file without read permission",
    () => {
      const file = configFile(JSON.stringify(SAVED));
      chmodSync(file, 0o000);
      const config = new ConfigStore(file);
      expect(config.unreadable()?.reason).toMatch(/EACCES/);
      chmodSync(file, 0o600);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(SAVED);
    },
  );

  it("writes updates when the file was read", () => {
    const file = configFile(JSON.stringify(SAVED));
    new ConfigStore(file).update({ language: "en" });
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
      ...SAVED,
      language: "en",
    });
  });
});

describe("openConfig", () => {
  it("opens a readable file without asking", async () => {
    const ask = vi.fn();
    const logger = log();
    const config = await openConfig(
      configFile(`\uFEFF${JSON.stringify(SAVED)}`),
      {},
      logger,
      ask,
    );
    expect(config?.get().computerId).toBe("computer-1");
    expect(ask).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("logs an unreadable file and quits when the person quits", async () => {
    const text = "{ broken";
    const file = configFile(text);
    const logger = log();
    const ask = vi.fn().mockResolvedValue(false);
    expect(await openConfig(file, {}, logger, ask)).toBeUndefined();
    expect(ask).toHaveBeenCalledWith({ file, reason: expect.any(String) });
    expect(logger.error).toHaveBeenCalledWith("desktop.config_unreadable", {
      file,
      error: expect.any(String),
    });
    expect(readFileSync(file, "utf8")).toBe(text);
  });

  it("reads the file again on Try Again", async () => {
    const file = configFile("{ broken");
    const ask = vi.fn().mockImplementation(async () => {
      writeFileSync(file, JSON.stringify(SAVED));
      return true;
    });
    const config = await openConfig(file, {}, log(), ask);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(config?.unreadable()).toBeUndefined();
    expect(config?.get().computerId).toBe("computer-1");
  });

  it("starts fresh once the person removed the file", async () => {
    const file = configFile("{ broken");
    const config = await openConfig(
      file,
      {},
      log(),
      vi.fn().mockImplementation(async () => {
        rmSync(file);
        return true;
      }),
    );
    expect(config?.unreadable()).toBeUndefined();
    expect(config?.get().computerId).toBeUndefined();
    expect(existsSync(file)).toBe(false);
  });
});
