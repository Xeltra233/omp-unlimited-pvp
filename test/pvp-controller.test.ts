import { describe, expect, it, mock } from "bun:test";
import {
  formatPvpStatus,
  getPvpArgumentCompletions,
  PvpController,
  PVP_STATUS_KEY,
  type PvpUi,
} from "../src/pvp-controller.js";
import { SettingsGuard, type SettingsLike } from "../src/settings-guard.js";

function createMockUi(): PvpUi & {
  statuses: Record<string, string | undefined>;
  notifications: Array<{ msg: string; type?: string }>;
} {
  const statuses: Record<string, string | undefined> = {};
  const notifications: Array<{ msg: string; type?: string }> = [];
  return {
    statuses,
    notifications,
    setStatus: mock((key: string, value: string | undefined) => { statuses[key] = value; }),
    notify: mock((msg: string, type?: "info" | "warning" | "error") => { notifications.push({ msg, type }); }),
  };
}

function createMockSettings(initial: Record<string, unknown> = {}): SettingsLike & {
  overrides: Record<string, unknown>;
} {
  const overrides = { ...initial };
  return {
    overrides,
    override: mock((path: string, value: unknown) => { overrides[path] = value; }),
    clearOverride: mock((path: string) => { delete overrides[path]; }),
    get: (path: string) => overrides[path],
    provenance: (path: string) => (path in overrides ? "runtime" : "default"),
  };
}

describe("native PVP retry budget", () => {
  it("offers only native retry-budget commands", () => {
    expect(getPvpArgumentCompletions("")).toEqual([
      { value: "on", label: "on" },
      { value: "off", label: "off" },
    ]);
    expect(getPvpArgumentCompletions("o")).toEqual([
      { value: "on", label: "on" },
      { value: "off", label: "off" },
    ]);
    expect(getPvpArgumentCompletions("fallback")).toBeNull();
    expect(getPvpArgumentCompletions("retry")).toBeNull();
  });

  it("only raises maxRetries, even with native retries disabled", () => {
    const original = {
      "retry.enabled": false,
      "retry.maxRetries": 4,
      "retry.baseDelayMs": 375,
      "retry.maxDelayMs": 6000,
      "retry.modelFallback": true,
      "retry.fallbackChains": { default: ["other/model"] },
    };
    const settings = createMockSettings(original);
    const guard = new SettingsGuard(settings);

    expect(guard.applyOverrides()).toBe(true);
    expect(settings.overrides).toEqual({
      ...original,
      "retry.maxRetries": 999999,
    });

    expect(settings.override).toHaveBeenCalledTimes(1);
    expect(settings.override).toHaveBeenCalledWith("retry.maxRetries", 999999);
    expect(guard.clearOverrides()).toBe(true);
    expect(settings.overrides).toEqual(original);
  });

  it("never lowers a higher limit or overwrites a newer host change on disable", () => {
    const settings = createMockSettings({ "retry.maxRetries": 1000000 });
    const guard = new SettingsGuard(settings);
    expect(guard.applyOverrides()).toBe(true);
    expect(settings.overrides["retry.maxRetries"]).toBe(1000000);
    expect(guard.clearOverrides()).toBe(true);
    expect(settings.overrides["retry.maxRetries"]).toBe(1000000);
    settings.overrides["retry.maxRetries"] = 1;
    expect(guard.applyOverrides()).toBe(true);
    settings.overrides["retry.maxRetries"] = 5;
    expect(guard.clearOverrides()).toBe(true);
    expect(settings.overrides["retry.maxRetries"]).toBe(5);
  });

  it("counts attempts only when OMP emits a native retry-start event", () => {
    const settings = createMockSettings({ "retry.enabled": true, "retry.maxRetries": 3 });
    const controller = new PvpController(settings);
    const ui = createMockUi();

    controller.handleCommand("on", { ui });
    expect(settings.overrides["retry.enabled"]).toBe(true);
    expect(settings.overrides["retry.maxRetries"]).toBe(999999);
    expect(ui.statuses[PVP_STATUS_KEY]).toBe("pvp on");

    controller.recordNativeRetryAttempt(2, ui);
    expect(controller.currentAttempt).toBe(2);
    expect(ui.statuses[PVP_STATUS_KEY]).toBe("pvp on (第 2 次重试)");
    expect(ui.notifications.map(entry => entry.msg)).toEqual(["PVP ON"]);

    controller.handleCommand("off", { ui });
    expect(settings.overrides).toEqual({ "retry.enabled": true, "retry.maxRetries": 3 });
    expect(ui.statuses[PVP_STATUS_KEY]).toBeUndefined();
  });

  it("keeps native fallback and backoff settings untouched while retrying", () => {
    const settings = createMockSettings({
      "retry.enabled": true,
      "retry.maxRetries": 3,
      "retry.baseDelayMs": 500,
      "retry.maxDelayMs": 8000,
      "retry.modelFallback": true,
      "retry.fallbackChains": { default: ["backup/model"] },
    });
    const controller = new PvpController(settings);
    const ui = createMockUi();

    controller.handleCommand("on", { ui });
    expect(settings.overrides).toEqual({
      "retry.enabled": true,
      "retry.maxRetries": 999999,
      "retry.baseDelayMs": 500,
      "retry.maxDelayMs": 8000,
      "retry.modelFallback": true,
      "retry.fallbackChains": { default: ["backup/model"] },
    });
  });

  it("keeps persistent mode on success and auto-disables after n successful turns", () => {
    const settings = createMockSettings();
    const controller = new PvpController(settings);
    const ui = createMockUi();
    const success = { role: "assistant", stopReason: "stop" } as any;

    controller.handleCommand("on", { ui });
    controller.recordNativeRetryAttempt(4, ui);
    controller.handleTurnEnd(success, ui);
    expect(controller.currentMode).toBe("persistent");
    expect(controller.currentAttempt).toBe(0);
    expect(ui.statuses[PVP_STATUS_KEY]).toBe("pvp on");

    controller.handleCommand("2", { ui });
    controller.handleTurnEnd(success, ui);
    expect(controller.currentSuccessCount).toBe(1);
    expect(ui.statuses[PVP_STATUS_KEY]).toBe("pvp 2 (1/2)");
    controller.handleTurnEnd(success, ui);
    expect(controller.currentMode).toBe("off");
    expect(ui.statuses[PVP_STATUS_KEY]).toBeUndefined();
    expect(ui.notifications.at(-1)?.msg).toBe("PVP OFF（已达 2 次成功）");
  });

  it("formats status with host retry count and native theme colors", () => {
    const theme = { fg: (color: string, text: string) => `[${color}]${text}[/${color}]` } as any;
    expect(formatPvpStatus("persistent", 3)).toBe("pvp on (第 3 次重试)");
    expect(formatPvpStatus("limited", 0, undefined, 3, 1)).toBe("pvp 3 (1/3)");
    expect(formatPvpStatus("persistent", 2, theme)).toBe("[muted]pvp on[/muted] [dim](第 2 次重试)[/dim]");
  });
});
