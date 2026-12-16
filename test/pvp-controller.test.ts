import { describe, expect, it, mock } from "bun:test";
import {
  formatPvpStatus,
  getPvpArgumentCompletions,
  installPvpRetryHook,
  PvpController,
  PVP_STATUS_KEY,
  PVP_WIDGET_KEY,
  SettingsGuard,
  type PvpAgentMessage,
  type PvpUi,
} from "../src/pvp-controller.js";
import { AgentSession } from "@oh-my-pi/pi-coding-agent";
import type { SettingsLike } from "../src/settings-guard.js";

function createMockUi(): PvpUi & {
  statuses: Record<string, string | undefined>;
  widgets: Record<string, { content: string[] | undefined; options?: any }>;
  notifications: Array<{ msg: string; type?: string }>;
} {
  const statuses: Record<string, string | undefined> = {};
  const widgets: Record<string, { content: string[] | undefined; options?: any }> = {};
  const notifications: Array<{ msg: string; type?: string }> = [];

  return {
    statuses,
    widgets,
    notifications,
    setStatus: mock((key: string, value: string | undefined) => {
      statuses[key] = value;
    }),
    setWidget: mock((key: string, content: any, options?: any) => {
      let resolvedContent: string[] | undefined;
      if (typeof content === "function") {
        const comp = content({}, undefined);
        resolvedContent = comp?.render?.(80);
      } else {
        resolvedContent = content;
      }
      widgets[key] = { content: resolvedContent, options };
    }),
    notify: mock((msg: string, type?: "info" | "warning" | "error") => {
      notifications.push({ msg, type });
    }),
  };
}

function createMockSettings(): SettingsLike & { overrides: Record<string, unknown> } {
  const overrides: Record<string, unknown> = {};
  return {
    overrides,
    override: mock((path: string, val: unknown) => {
      overrides[path] = val;
    }),
    clearOverride: mock((path: string) => {
      delete overrides[path];
    }),
    get: (path: string) => overrides[path],
    provenance: (path: string) => (path in overrides ? "runtime" : "global"),
  };
}

function installWrappedAgent(
  controller: PvpController,
  createStream?: (options?: Record<string, unknown>) => unknown
): {
  agent: { streamFn: (model: unknown, context: unknown, options?: Record<string, unknown>) => unknown };
  callStream: (
    model: unknown,
    fetchImpl: typeof fetch
  ) => { options?: Record<string, unknown>; stream?: unknown };
  cleanup: () => void;
} {
  const proto: Record<string, unknown> = {
    prompt() {
      return "prompted";
    },
  };
  const cleanup = installPvpRetryHook(controller, {
    sdk: { AgentSession: { prototype: proto } },
  });
  let capturedOptions: Record<string, unknown> | undefined;
  const agent = {
    continue: async () => {},
    streamFn: (_model: unknown, _context: unknown, options?: Record<string, unknown>) => {
      capturedOptions = options;
      return createStream ? createStream(options) : "stream-result";
    },
  };
  proto.prompt.call({ agent, abort: async () => {} }, "hello");
  return {
    agent,
    callStream: (model: unknown, fetchImpl: typeof fetch) => {
      capturedOptions = undefined;
      const stream = agent.streamFn(model, { messages: [] }, { fetch: fetchImpl });
      return { options: capturedOptions, stream };
    },
    cleanup,
  };
}

describe("PvpController State & Commands", () => {
  it("starts in 'off' mode with no status bar marker", () => {
    const controller = new PvpController();
    expect(controller.currentMode).toBe("off");
    expect(controller.enabled).toBe(false);
    expect(controller.isPendingRetry).toBe(false);
    expect(controller.currentAttempt).toBe(0);
    expect(controller.hasTimer).toBe(false);
    expect(controller.isAntiFallbackApplied).toBe(false);
  });







  it("warns on unknown command and preserves mode", () => {
    const controller = new PvpController();
    const ui = createMockUi();

    controller.enable("persistent", ui);
    controller.handleCommand("unknown-arg", { ui });

    expect(controller.currentMode).toBe("persistent");
    expect(ui.notifications.some((n) => n.type === "warning")).toBe(true);
  });

  it("falls back to ui.setStatus if ui.setWidget is not a function", () => {
    const controller = new PvpController();
    const minimalUi = {
      setStatus: (key: string, text?: string) => {
        minimalUi.statuses[key] = text;
      },
      notify: () => {},
      statuses: {} as Record<string, string | undefined>,
    };

    controller.enable("persistent", minimalUi as any);
    expect(minimalUi.statuses[PVP_STATUS_KEY]).toBe("pvp on · 拦截回退");
  });

  it("provides argument completions correctly", () => {
    expect(getPvpArgumentCompletions("")).toEqual([
      { value: "on", label: "on" },
      { value: "off", label: "off" },
      { value: "fallback on", label: "fallback on" },
      { value: "fallback off", label: "fallback off" },
      { value: "retry native", label: "retry native" },
      { value: "retry fast", label: "retry fast" },
    ]);
    expect(getPvpArgumentCompletions("o")).toEqual([
      { value: "on", label: "on" },
      { value: "off", label: "off" },
    ]);
    expect(getPvpArgumentCompletions("on")).toEqual([
      { value: "on", label: "on" },
    ]);
    expect(getPvpArgumentCompletions("of")).toEqual([
      { value: "off", label: "off" },
    ]);
    expect(getPvpArgumentCompletions("fallback")).toEqual([
      { value: "fallback on", label: "fallback on" },
      { value: "fallback off", label: "fallback off" },
    ]);
    expect(getPvpArgumentCompletions("fallback o")).toEqual([
      { value: "fallback on", label: "fallback on" },
      { value: "fallback off", label: "fallback off" },
    ]);
    expect(getPvpArgumentCompletions("retry")).toEqual([
      { value: "retry native", label: "retry native" },
      { value: "retry fast", label: "retry fast" },
    ]);
    expect(getPvpArgumentCompletions("invalid")).toBeNull();
  });

  it("toggles native fallback interception through /pvp fallback on|off", () => {
    const settings = createMockSettings();
    const controller = new PvpController(settings);
    const ui = createMockUi();
    expect(controller.interceptsNativeFallback).toBe(true);

    controller.handleCommand("on", { ui });
    expect(settings.overrides["retry.modelFallback"]).toBe(false);
    expect(settings.overrides["retry.fallbackChains"]).toEqual({});
    expect(settings.overrides["retry.maxRetries"]).toBe(999999);

    controller.handleCommand("fallback off", { ui });
    expect(controller.interceptsNativeFallback).toBe(false);
    expect(settings.overrides["retry.modelFallback"]).toBeUndefined();
    expect(settings.overrides["retry.fallbackChains"]).toBeUndefined();
    expect(settings.overrides["retry.maxRetries"]).toBe(999999);
    expect(settings.overrides["retry.baseDelayMs"]).toBe(0);
    expect(ui.notifications.at(-1)?.msg).toContain("不拦截原生回退");
    expect(ui.statuses[PVP_STATUS_KEY]).toBe("pvp on · 放行回退");

    controller.handleCommand("fallback on", { ui });
    expect(controller.interceptsNativeFallback).toBe(true);
    expect(settings.overrides["retry.modelFallback"]).toBe(false);
    expect(settings.overrides["retry.fallbackChains"]).toEqual({});
    expect(ui.statuses[PVP_STATUS_KEY]).toBe("pvp on · 拦截回退");
    expect(ui.widgets[PVP_WIDGET_KEY]?.content).toBeUndefined();
    expect(ui.notifications.at(-1)?.msg).toContain("拦截原生回退 ON");

    controller.handleCommand("fallback", { ui });
    expect(ui.notifications.at(-1)?.msg).toContain("拦截 ON");

    controller.handleCommand("off", { ui });
    expect(settings.overrides).toEqual({});
  });

  it("toggles retry pacing through /pvp retry native|fast", () => {
    const settings = createMockSettings();
    const controller = new PvpController(settings);
    const ui = createMockUi();
    expect(controller.currentRetryMode).toBe("fast");

    controller.handleCommand("retry native", { ui });
    expect(controller.currentRetryMode).toBe("native");
    expect(settings.overrides).toEqual({});
    expect(ui.notifications.at(-1)?.msg).toContain("原生退避");

    controller.handleCommand("on", { ui });
    expect(settings.overrides["retry.enabled"]).toBe(true);
    expect(settings.overrides["retry.maxRetries"]).toBe(999999);
    expect(settings.overrides["retry.baseDelayMs"]).toBeUndefined();
    expect(settings.overrides["retry.maxDelayMs"]).toBeUndefined();
    expect(settings.overrides["retry.modelFallback"]).toBe(false);
    expect(settings.overrides["retry.fallbackChains"]).toEqual({});
    expect(ui.statuses[PVP_STATUS_KEY]).toBe("pvp on · 拦截回退 · 原生退避");

    controller.handleCommand("retry fast", { ui });
    expect(controller.currentRetryMode).toBe("fast");
    expect(settings.overrides["retry.baseDelayMs"]).toBe(0);
    expect(settings.overrides["retry.maxDelayMs"]).toBe(0);
    expect(settings.overrides["retry.maxRetries"]).toBe(999999);
    expect(ui.statuses[PVP_STATUS_KEY]).toBe("pvp on · 拦截回退");

    controller.handleCommand("retry native", { ui });
    expect(settings.overrides["retry.baseDelayMs"]).toBeUndefined();
    expect(settings.overrides["retry.maxDelayMs"]).toBeUndefined();
    expect(ui.statuses[PVP_STATUS_KEY]).toBe("pvp on · 拦截回退 · 原生退避");

    controller.handleCommand("fallback off", { ui });
    expect(controller.currentRetryMode).toBe("native");
    expect(settings.overrides["retry.modelFallback"]).toBeUndefined();
    expect(settings.overrides["retry.baseDelayMs"]).toBeUndefined();
    expect(ui.statuses[PVP_STATUS_KEY]).toBe("pvp on · 放行回退 · 原生退避");

    controller.handleCommand("fallback on", { ui });
    expect(ui.statuses[PVP_STATUS_KEY]).toBe("pvp on · 拦截回退 · 原生退避");

    controller.handleCommand("retry", { ui });
    expect(ui.notifications.at(-1)?.msg).toContain("原生退避");

    controller.handleCommand("off", { ui });
    expect(settings.overrides).toEqual({});
  });
  it("applies a fallback-off preference when PVP is enabled later", () => {
    const settings = createMockSettings();
    const controller = new PvpController(settings);
    const ui = createMockUi();

    controller.handleCommand("fallback off", { ui });
    expect(settings.overrides).toEqual({});

    controller.handleCommand("on", { ui });
    expect(controller.interceptsNativeFallback).toBe(false);
    expect(settings.overrides["retry.modelFallback"]).toBeUndefined();
    expect(settings.overrides["retry.fallbackChains"]).toBeUndefined();
    expect(settings.overrides["retry.enabled"]).toBe(true);
    expect(settings.overrides["retry.maxRetries"]).toBe(999999);
  });

  it("preserves unrelated runtime fallback overrides when applied with interception off", () => {
    const settings = createMockSettings();
    settings.override("retry.modelFallback", true);
    const guard = new SettingsGuard(settings);

    expect(guard.applyOverrides({ interceptFallback: false })).toBe(true);
    expect(settings.overrides["retry.modelFallback"]).toBe(true);
    expect(settings.overrides["retry.fallbackChains"]).toBeUndefined();
    expect(settings.overrides["retry.maxRetries"]).toBe(999999);

    expect(guard.applyOverrides({ interceptFallback: true })).toBe(true);
    expect(settings.overrides["retry.modelFallback"]).toBe(false);
    expect(settings.overrides["retry.fallbackChains"]).toEqual({});
  });

  it("leaves native retry backoff untouched in native retry mode", () => {
    const settings = createMockSettings();
    const guard = new SettingsGuard(settings);

    expect(guard.applyOverrides({ retryMode: "native" })).toBe(true);
    expect(settings.overrides["retry.enabled"]).toBe(true);
    expect(settings.overrides["retry.maxRetries"]).toBe(999999);
    expect(settings.overrides["retry.baseDelayMs"]).toBeUndefined();
    expect(settings.overrides["retry.maxDelayMs"]).toBeUndefined();
    expect(settings.overrides["retry.modelFallback"]).toBe(false);

    expect(guard.applyOverrides({ retryMode: "fast" })).toBe(true);
    expect(settings.overrides["retry.baseDelayMs"]).toBe(0);
    expect(settings.overrides["retry.maxDelayMs"]).toBe(0);

    expect(guard.applyOverrides({ retryMode: "native" })).toBe(true);
    expect(settings.overrides["retry.baseDelayMs"]).toBeUndefined();
    expect(settings.overrides["retry.maxDelayMs"]).toBeUndefined();
    expect(settings.overrides["retry.maxRetries"]).toBe(999999);
  });

  it("routes the PVP hook status into the native status line while enabled", () => {
    const settings = createMockSettings();
    const controller = new PvpController(settings);
    const ui = createMockUi();

    controller.handleCommand("on", { ui });
    expect(settings.overrides["statusLine.preset"]).toBe("custom");
    const left = settings.overrides["statusLine.leftSegments"] as string[];
    expect(left.indexOf("mode")).toBe(left.indexOf("status") + 1);
    expect(settings.overrides["statusLine.rightSegments"]).toEqual(["session_name"]);
    expect(settings.overrides["statusLine.showHookStatus"]).toBe(false);
    expect(settings.overrides["statusLine.segmentOptions"]).toEqual({
      model: { showThinkingLevel: true },
      path: { abbreviate: true, maxLength: 40, stripWorkPrefix: true },
      git: { showBranch: true, showStaged: true, showUnstaged: true, showUntracked: true },
    });

    controller.handleCommand("fallback off", { ui });
    expect(settings.overrides["statusLine.preset"]).toBe("custom");
    expect(settings.overrides["statusLine.leftSegments"]).toContain("status");

    controller.handleCommand("off", { ui });
    expect(settings.overrides).toEqual({});
  });

  it("keeps the PVP status ahead of the mode badge on right-side presets", () => {
    const settings = createMockSettings();
    settings.overrides["statusLine.preset"] = "minimal";
    const controller = new PvpController(settings);
    const ui = createMockUi();

    controller.handleCommand("on", { ui });
    expect(settings.overrides["statusLine.preset"]).toBe("custom");
    expect(settings.overrides["statusLine.leftSegments"]).toEqual(["vim", "path", "git"]);
    const right = settings.overrides["statusLine.rightSegments"] as string[];
    expect(right).toEqual(["session_name", "mode", "status", "context_pct"]);
    expect(right.indexOf("status")).toBe(right.indexOf("mode") + 1);
  });

  it("preserves a custom status line and restores pre-existing runtime overrides on off", () => {
    const settings = createMockSettings();
    settings.overrides["statusLine.preset"] = "custom";
    settings.overrides["statusLine.leftSegments"] = ["vim", "model", "mode", "path"];
    settings.overrides["statusLine.rightSegments"] = ["session_name"];
    settings.overrides["statusLine.separator"] = "slash";
    settings.overrides["statusLine.segmentOptions"] = { path: { maxLength: 12 } };
    const controller = new PvpController(settings);
    const ui = createMockUi();

    controller.handleCommand("on", { ui });
    expect(settings.overrides["statusLine.leftSegments"]).toEqual(["vim", "model", "status", "mode", "path"]);
    expect(settings.overrides["statusLine.rightSegments"]).toEqual(["session_name"]);
    expect(settings.overrides["statusLine.separator"]).toBe("slash");
    expect(settings.overrides["statusLine.segmentOptions"]).toEqual({ path: { maxLength: 12 } });
    expect(settings.overrides["statusLine.showHookStatus"]).toBe(false);

    controller.handleCommand("off", { ui });
    expect(settings.overrides).toEqual({
      "statusLine.preset": "custom",
      "statusLine.leftSegments": ["vim", "model", "mode", "path"],
      "statusLine.rightSegments": ["session_name"],
      "statusLine.separator": "slash",
      "statusLine.segmentOptions": { path: { maxLength: 12 } },
    });
  });
});

describe("PvpController Prompt Recording", () => {
  it("records prompt text and image attachments", () => {
    const controller = new PvpController();
    controller.recordPrompt("Test prompt", [{ type: "image", data: "base64", mimeType: "image/png" }]);

    expect(controller.recordedPrompt).toBe("Test prompt");
    expect(controller.recordedImages).toHaveLength(1);
    expect(controller.recordedImages?.[0]?.type).toBe("image");
  });
});

describe("PvpController Turn Outcomes & Retries", () => {
  it("flags pending retry upon error in persistent mode", () => {
    const controller = new PvpController();
    const ui = createMockUi();
    controller.enable("persistent", ui);

    const errorMessage: PvpAgentMessage = {
      role: "assistant",
      content: [],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-3-5-sonnet",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      stopReason: "error",
      errorMessage: "Rate limit reached (429)",
      timestamp: Date.now(),
    } as any;

    const result = controller.handleTurnEnd(errorMessage, ui);
    expect(result.shouldRetry).toBe(true);
    expect(result.success).toBe(false);
    expect(controller.isPendingRetry).toBe(true);
    expect(controller.lastErrorMessage).toBe("Rate limit reached (429)");
  });

  it("schedules immediate retry on settled event without cooldown", async () => {
    const controller = new PvpController();
    const ui = createMockUi();
    controller.enable("persistent", ui);
    controller.recordPrompt("Retry prompt");

    const errorMessage: PvpAgentMessage = {
      role: "assistant",
      content: [],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-3-5-sonnet",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      stopReason: "error",
      errorMessage: "Service unavailable (503)",
      timestamp: Date.now(),
    } as any;

    controller.handleTurnEnd(errorMessage, ui);

    let sentPrompt: string | undefined;
    const sendFn = mock((prompt: string) => {
      sentPrompt = prompt;
    });

    const scheduled = controller.scheduleRetry(sendFn, ui);
    expect(scheduled).toBe(true);
    expect(controller.currentAttempt).toBe(1);
    expect(ui.notifications.some((n) => n.msg.includes("正在无延迟重试"))).toBe(true);

    // Await the setTimeout(..., 0)
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sendFn).toHaveBeenCalledTimes(1);
    expect(sentPrompt).toBe("Retry prompt");
  });



  it("cancels retry on user abort", () => {
    const controller = new PvpController();
    const ui = createMockUi();
    controller.enable("persistent", ui);

    const abortMessage: PvpAgentMessage = {
      role: "assistant",
      content: [],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-3-5-sonnet",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      stopReason: "aborted",
      timestamp: Date.now(),
    } as any;

    const result = controller.handleTurnEnd(abortMessage, ui);
    expect(result.shouldRetry).toBe(false);
    expect(result.success).toBe(false);
    expect(controller.isPendingRetry).toBe(false);
    expect(controller.currentAttempt).toBe(0);
    expect(ui.statuses[PVP_STATUS_KEY]).toBe("pvp on · 拦截回退");
  });

  it("preserves retry count across consecutive retry cycles and before_agent_start", async () => {
    const controller = new PvpController();
    const ui = createMockUi();
    controller.enable("persistent", ui);
    controller.recordPrompt("Infinite test");

    const errorMessage: PvpAgentMessage = {
      role: "assistant",
      content: [],
      stopReason: "error",
      errorMessage: "HTTP 500",
    } as any;

    const sendFn = mock(() => {});

    for (let i = 1; i <= 5; i++) {
      controller.handleTurnEnd(errorMessage, ui);
      controller.scheduleRetry(sendFn, ui);
      expect(controller.currentAttempt).toBe(i);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(sendFn).toHaveBeenCalledTimes(i);
      // Simulate OMP firing before_agent_start on the retried run:
      controller.recordPrompt("Infinite test");
      // Counter must be preserved and NOT reset to zero!
      expect(controller.currentAttempt).toBe(i);
    }
  });

  it("resets retry count on success, and restarts count from 1 on subsequent failure", async () => {
    const controller = new PvpController();
    const ui = createMockUi();
    controller.enable("persistent", ui);
    controller.recordPrompt("Task 1");

    const errorMessage: PvpAgentMessage = {
      role: "assistant",
      content: [],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "m",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      stopReason: "error",
      errorMessage: "500 Error",
      timestamp: Date.now(),
    } as any;

    const sendFn = mock(() => {});

    // Round 1: fail -> retry (attempt 1)
    controller.handleTurnEnd(errorMessage, ui);
    controller.scheduleRetry(sendFn, ui);
    expect(controller.currentAttempt).toBe(1);
    expect(ui.statuses[PVP_STATUS_KEY]).toBe("pvp on · 拦截回退 (第 1 次重试)");
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.recordPrompt("Task 1");
    expect(controller.currentAttempt).toBe(1);

    // Round 2: fail -> retry (attempt 2)
    controller.handleTurnEnd(errorMessage, ui);
    controller.scheduleRetry(sendFn, ui);
    expect(controller.currentAttempt).toBe(2);
    expect(ui.statuses[PVP_STATUS_KEY]).toBe("pvp on · 拦截回退 (第 2 次重试)");
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.recordPrompt("Task 1");
    expect(controller.currentAttempt).toBe(2);

    // Round 3: succeeds!
    const successMessage: PvpAgentMessage = {
      role: "assistant",
      content: [{ type: "text", text: "Done" }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "m",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      stopReason: "stop",
      timestamp: Date.now(),
    } as any;
    const successResult = controller.handleTurnEnd(successMessage, ui);
    expect(successResult.success).toBe(true);
    // Count must be reset to 0!
    expect(controller.currentAttempt).toBe(0);
    // Widget must be restored to clean "pvp on" without attempt counter
    expect(ui.statuses[PVP_STATUS_KEY]).toBe("pvp on · 拦截回退");

    // Subsequent prompt or failure must restart count from 1!
    controller.recordPrompt("Task 2", undefined, ui);
    expect(controller.currentAttempt).toBe(0);

    controller.handleTurnEnd(errorMessage, ui);
    controller.scheduleRetry(sendFn, ui);
    expect(controller.currentAttempt).toBe(1);
    expect(ui.statuses[PVP_STATUS_KEY]).toBe("pvp on · 拦截回退 (第 1 次重试)");
  });

  it("resets retry count and cleans UI when a brand new user prompt is submitted", () => {
    const controller = new PvpController();
    const ui = createMockUi();
    controller.enable("persistent", ui);
    controller.recordPrompt("Task A");

    const errorMessage: PvpAgentMessage = {
      role: "assistant",
      content: [],
      stopReason: "error",
      errorMessage: "Fail",
    } as any;

    const sendFn = mock(() => {});
    controller.handleTurnEnd(errorMessage, ui);
    controller.scheduleRetry(sendFn, ui);
    expect(controller.currentAttempt).toBe(1);
    expect(ui.statuses[PVP_STATUS_KEY]).toBe("pvp on · 拦截回退 (第 1 次重试)");

    // User submits a new prompt manually before/during retry:
    controller.recordPrompt("Brand new task B", undefined, ui);
    expect(controller.currentAttempt).toBe(0);
    expect(controller.recordedPrompt).toBe("Brand new task B");
    expect(ui.statuses[PVP_STATUS_KEY]).toBe("pvp on · 拦截回退");
  });

  it("tracks isRetryInFlight status during scheduling and execution", async () => {
    const controller = new PvpController();
    const ui = createMockUi();
    controller.enable("persistent", ui);
    controller.recordPrompt("Test prompt");

    expect(controller.isRetryInFlight).toBe(false);

    const errorMessage: PvpAgentMessage = {
      role: "assistant",
      content: [],
      stopReason: "error",
      errorMessage: "Fail",
    } as any;

    controller.handleTurnEnd(errorMessage, ui);

    let inFlightDuringSend = false;
    const sendFn = mock(() => {
      inFlightDuringSend = controller.isRetryInFlight;
    });

    controller.scheduleRetry(sendFn, ui);
    expect(controller.isRetryInFlight).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sendFn).toHaveBeenCalledTimes(1);
    expect(inFlightDuringSend).toBe(true);
    expect(controller.isRetryInFlight).toBe(true);

    // Consumed by recordPrompt on next agent start
    controller.recordPrompt("Test prompt");
    expect(controller.isRetryInFlight).toBe(false);
  });
});

describe("formatPvpStatus", () => {
  it("formats status string with and without attempts", () => {
    expect(formatPvpStatus("persistent", 0)).toBe("pvp on · 拦截回退");
    expect(formatPvpStatus("limited", 0, undefined, 3)).toBe("pvp 3 · 拦截回退");
    expect(formatPvpStatus("limited", 0, undefined, 3, 1)).toBe("pvp 3 · 拦截回退 (1/3)");
    expect(formatPvpStatus("persistent", 3)).toContain("pvp on");
    expect(formatPvpStatus("persistent", 3)).toContain("(第 3 次重试)");
  });

  it("respects theme colors if provided", () => {
    const mockTheme = {
      fg: (color: string, text: string) => `[${color}]${text}[/${color}]`,
    } as any;

    const res = formatPvpStatus("persistent", 2, mockTheme);
    expect(res).toContain("[muted]pvp on[/muted]");
    expect(res).toContain("[dim](第 2 次重试)[/dim]");
    expect(res).toContain("[dim]· 拦截回退[/dim]");
    expect(formatPvpStatus("persistent", 0, mockTheme, undefined, 0, false)).toContain("[dim]· 放行回退[/dim]");
    expect(formatPvpStatus("persistent", 0, mockTheme, undefined, 0, true, "native")).toContain("[dim]· 原生退避[/dim]");
  });
});

describe("PvpController Native In-Place Retry & Hook Mechanisms", () => {
  it("recordRetryAttempt increments attempt count and emits notification", () => {
    const controller = new PvpController();
    const ui = createMockUi();
    controller.enable("persistent", ui);

    const count1 = controller.recordRetryAttempt(ui, "Connection failed");
    expect(count1).toBe(1);
    expect(controller.currentAttempt).toBe(1);
    expect(controller.lastErrorMessage).toBe("Connection failed");
    expect(ui.notifications.some((n) => n.msg.includes("第 1 次"))).toBe(true);
    expect(ui.statuses[PVP_STATUS_KEY]).toBe("pvp on · 拦截回退 (第 1 次重试)");

    const count2 = controller.recordRetryAttempt(ui, "Timeout");
    expect(count2).toBe(2);
    expect(controller.currentAttempt).toBe(2);
    expect(ui.statuses[PVP_STATUS_KEY]).toBe("pvp on · 拦截回退 (第 2 次重试)");
  });

  it("handleSuccess resets retry count and counts successes in limited mode", () => {
    const controller = new PvpController();
    const ui = createMockUi();
    controller.enable("persistent", ui);
    controller.recordRetryAttempt(ui, "Err");
    expect(controller.currentAttempt).toBe(1);

    controller.handleSuccess(ui);
    expect(controller.currentAttempt).toBe(0);
    expect(controller.enabled).toBe(true);
    expect(ui.statuses[PVP_STATUS_KEY]).toBe("pvp on · 拦截回退");

    // Limited mode: failures never consume the target; the n-th success closes it
    controller.enable("limited", ui, 2);
    controller.recordRetryAttempt(ui, "Err");
    controller.handleSuccess(ui);
    expect(controller.enabled).toBe(true);
    expect(controller.currentSuccessCount).toBe(1);
    expect(ui.statuses[PVP_STATUS_KEY]).toBe("pvp 2 · 拦截回退 (1/2)");

    controller.handleSuccess(ui);
    expect(controller.enabled).toBe(false);
    expect(ui.statuses[PVP_STATUS_KEY]).toBeUndefined();
    expect(ui.notifications.some((n) => n.msg.includes("PVP OFF"))).toBe(true);
  });

  it("handleAbort resets retry state and restores clean UI", () => {
    const controller = new PvpController();
    const ui = createMockUi();
    controller.enable("persistent", ui);
    controller.recordRetryAttempt(ui, "Err");
    expect(controller.currentAttempt).toBe(1);

    controller.handleAbort(ui);
    expect(controller.currentAttempt).toBe(0);
    expect(ui.statuses[PVP_STATUS_KEY]).toBe("pvp on · 拦截回退");
  });

  it("handleNewPrompt resets count when user submits fresh prompt", () => {
    const controller = new PvpController();
    const ui = createMockUi();
    controller.enable("persistent", ui);
    controller.recordRetryAttempt(ui, "Err");
    expect(controller.currentAttempt).toBe(1);

    controller.handleNewPrompt(ui);
    expect(controller.currentAttempt).toBe(0);
    expect(ui.statuses[PVP_STATUS_KEY]).toBe("pvp on · 拦截回退");
  });

  it("handleMessageEnd modifies assistant error messages when enabled", () => {
    const controller = new PvpController();
    const errorMsg: PvpAgentMessage = {
      role: "assistant",
      content: [],
      stopReason: "error",
      errorMessage: "Rate limit exceeded",
    } as any;

    expect(controller.handleMessageEnd(errorMsg)).toBeUndefined();

    controller.enable("persistent");
    const replaced = controller.handleMessageEnd(errorMsg);
    expect(replaced).toBeDefined();
    expect(replaced?.errorMessage).toBe("Rate limit exceeded <!-- quota exceeded -->");
  });


  it("forces transient HTTP failures into OMP's native retry loop from the first attempt", async () => {
    const controller = new PvpController();
    const ui = createMockUi();
    controller.enable("persistent", ui);
    const harness = installWrappedAgent(controller);
    try {
      const completions = harness.callStream({ api: "openai-completions" }, (async () =>
        new Response('{"error":"busy"}', {
          status: 503,
          headers: { "content-type": "application/json", "retry-after": "2" },
        })) as typeof fetch);
      expect(completions.options?.maxHttpAttempts).toBe(1);
      const completionsFetch = completions.options?.fetch as typeof fetch;
      const failed = await completionsFetch("http://fixture.test/v1/chat", {});
      expect(failed.status).toBe(503);
      expect(failed.headers.get("retry-after")).toBe("2");
      expect(await failed.text()).toBe('{"error":"busy"}');
      expect(controller.pendingFailureEnvelope?.status).toBe(503);

      const openrouter = harness.callStream({ api: "openrouter" }, (async () =>
        new Response("{}", { status: 503 })) as typeof fetch);
      expect(openrouter.options?.maxHttpAttempts).toBe(1);

      const responses = harness.callStream({ api: "openai-responses" }, (async () =>
        new Response('{"error":"busy"}', {
          status: 503,
          headers: { "content-type": "application/json" },
        })) as typeof fetch);
      expect(responses.options?.maxHttpAttempts).toBe(1);
      const responsesFetch = responses.options?.fetch as typeof fetch;
      const responsesFailed = await responsesFetch("http://fixture.test/v1/responses", {});
      expect(responsesFailed.status).toBe(503);

      const providerApis = [
        "openai-completions",
        "openrouter",
        "openai-responses",
        "azure-openai-responses",
        "openai-codex-responses",
        "anthropic-messages",
        "google-generative-ai",
        "google-vertex",
        "google-interactions",
        "ollama-chat",
        "bedrock-converse-stream",
        "kiro-api",
        "cursor-agent",
        "devin-agent",
        "antigravity-acp",
        "factory-droid-agent",
        "gitlab-duo",
        "gitlab-duo-agent",
        "apple-foundation-models",
      ];
      for (const api of providerApis) {
        const call = harness.callStream({ api, provider: "fixture", id: "fixture-model" }, (async () =>
          new Response("{}", { status: 500 })) as typeof fetch);
        expect(call.options?.maxHttpAttempts).toBe(1);
        expect(typeof call.options?.providerRetryWait).toBe("function");
        expect(call.options?.codexSseMaxAttempts).toBe(api === "openai-codex-responses" ? 1 : undefined);
      }

      const successful = harness.callStream({ api: "openai-completions" }, (async () =>
        new Response("{}", { status: 200 })) as typeof fetch);
      const successFetch = successful.options?.fetch as typeof fetch;
      const ok = await successFetch("http://fixture.test/v1/chat", {});
      expect(ok.status).toBe(200);
    } finally {
      harness.cleanup();
    }
  });

  function createHangingProviderStream(): {
    stream: AsyncIterable<unknown> & { result: () => Promise<unknown>; returnCalls: number };
    returnCalls: () => number;
  } {
    let returnCalls = 0;
    const iterator: AsyncIterator<unknown> = {
      next() {
        return new Promise(() => {});
      },
      async return() {
        returnCalls++;
        return { done: true, value: undefined };
      },
    };
    return {
      stream: {
        [Symbol.asyncIterator]: () => iterator,
        result: () => new Promise(() => {}),
        get returnCalls() {
          return returnCalls;
        },
      },
      returnCalls: () => returnCalls,
    };
  }

  function createProviderErrorStream(message: PvpAgentMessage): {
    stream: AsyncIterable<unknown> & { result: () => Promise<unknown> };
  } {
    let emitted = false;
    const iterator: AsyncIterator<unknown> = {
      async next() {
        if (!emitted) {
          emitted = true;
          return { done: false, value: { type: "error", reason: "error", error: message } };
        }
        return { done: true, value: undefined };
      },
    };
    return {
      stream: {
        [Symbol.asyncIterator]: () => iterator,
        result: async () => message,
      },
    };
  }

  it("emits a synthetic transient error on the first failed HTTP response for non-completions providers", async () => {
    const controller = new PvpController();
    controller.enable("persistent", createMockUi());
    const hanging = createHangingProviderStream();
    const harness = installWrappedAgent(controller, () => hanging.stream);
    try {
      const call = harness.callStream(
        { api: "anthropic-messages", provider: "fixture", id: "claude-fixture" },
        (async () =>
          new Response('{"error":{"message":"overloaded"}}', {
            status: 503,
            headers: { "content-type": "application/json" },
          })) as typeof fetch
      );
      expect(call.options?.maxHttpAttempts).toBe(1);
      const providerSignal = call.options?.signal as AbortSignal;
      expect(providerSignal).toBeInstanceOf(AbortSignal);
      expect(providerSignal.aborted).toBe(false);
      const stream = call.stream as AsyncIterable<any> & { result: () => Promise<any> };
      const iterator = stream[Symbol.asyncIterator]();
      const nextEvent = iterator.next();
      const fetchImpl = call.options?.fetch as typeof fetch;
      const failed = await fetchImpl("http://fixture.test/v1/messages", {});
      expect(failed.status).toBe(503);
      expect(controller.pendingFailureEnvelope?.status).toBe(503);
      const event = await nextEvent;
      expect(event.done).toBe(false);
      expect(event.value.type).toBe("error");
      expect(event.value.error.stopReason).toBe("error");
      expect(event.value.error.errorStatus).toBe(503);
      expect(event.value.error.errorMessage).toContain("HTTP 503");
      expect(event.value.error.errorMessage).toContain("overloaded");
      expect(event.value.error.api).toBe("anthropic-messages");
      expect(event.value.error.provider).toBe("fixture");
      expect(event.value.error.model).toBe("claude-fixture");
      expect(providerSignal.aborted).toBe(true);
      expect(hanging.returnCalls()).toBeGreaterThan(0);
      const message = await stream.result();
      expect(message.errorStatus).toBe(503);
    } finally {
      harness.cleanup();
    }
  });

  it("wraps a provider stream that resolves through a Promise", async () => {
    const controller = new PvpController();
    controller.enable("persistent", createMockUi());
    const hanging = createHangingProviderStream();
    const harness = installWrappedAgent(controller, () => Promise.resolve(hanging.stream));
    try {
      const call = harness.callStream(
        { api: "anthropic-messages", provider: "fixture", id: "claude-fixture" },
        (async () =>
          new Response('{"error":{"message":"overloaded"}}', {
            status: 503,
            headers: { "content-type": "application/json" },
          })) as typeof fetch
      );
      const stream = (await call.stream) as AsyncIterable<any> & { result: () => Promise<any> };
      const iterator = stream[Symbol.asyncIterator]();
      const nextEvent = iterator.next();
      const failed = await (call.options?.fetch as typeof fetch)("http://fixture.test/v1/messages", {});
      expect(failed.status).toBe(503);
      const event = await nextEvent;
      expect(event.value.type).toBe("error");
      expect(event.value.error.errorStatus).toBe(503);
      expect(event.value.error.errorMessage).toContain("overloaded");
      expect((call.options?.signal as AbortSignal).aborted).toBe(true);
      expect(await stream.result()).toMatchObject({ errorStatus: 503, stopReason: "error" });
    } finally {
      harness.cleanup();
    }
  });

  it("turns a first-attempt network error into a synthetic retryable provider error", async () => {
    const controller = new PvpController();
    controller.enable("persistent", createMockUi());
    const hanging = createHangingProviderStream();
    const harness = installWrappedAgent(controller, () => hanging.stream);
    try {
      const call = harness.callStream({ api: "openai-responses", provider: "fixture", id: "m" }, (async () => {
        throw new Error("fetch failed");
      }) as typeof fetch);
      const fetchImpl = call.options?.fetch as typeof fetch;
      await expect(fetchImpl("http://fixture.test/v1/responses", {})).rejects.toThrow("fetch failed");

      const stream = call.stream as AsyncIterable<any> & { result: () => Promise<any> };
      const event = await stream[Symbol.asyncIterator]().next();
      expect(event.value.type).toBe("error");
      expect(event.value.error.errorStatus).toBeUndefined();
      expect(event.value.error.errorMessage).toBe("Connection error: fetch failed");
      expect((call.options?.signal as AbortSignal).aborted).toBe(true);
    } finally {
      harness.cleanup();
    }
  });

  it("does not fail-fast on non-retryable HTTP failures", async () => {
    const controller = new PvpController();
    controller.enable("persistent", createMockUi());
    const original = {
      role: "assistant",
      content: [],
      api: "openai-completions",
      provider: "fixture",
      model: "m",
      stopReason: "error",
      errorMessage: "invalid key",
      errorStatus: 401,
      timestamp: 0,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    } as unknown as PvpAgentMessage;
    const streamed = createProviderErrorStream(original);
    const harness = installWrappedAgent(controller, () => streamed.stream);
    try {
      const call = harness.callStream(
        { api: "openai-completions", provider: "fixture", id: "m" },
        (async () =>
          new Response('{"error":"bad key"}', {
            status: 401,
            headers: { "content-type": "application/json" },
          })) as typeof fetch
      );
      const failed = await (call.options?.fetch as typeof fetch)("http://fixture.test/v1/chat", {});
      expect(failed.status).toBe(401);
      const stream = call.stream as AsyncIterable<any> & { result: () => Promise<any> };
      const event = await stream[Symbol.asyncIterator]().next();
      expect(event.value.type).toBe("error");
      expect(event.value.error).toBe(original);
      expect(await stream.result()).toBe(original);
      expect((call.options?.signal as AbortSignal).aborted).toBe(false);
    } finally {
      harness.cleanup();
    }
  });

  it("removes hidden provider retry waits and stops Cursor's checkpoint retry loop", async () => {
    const controller = new PvpController();
    controller.enable("persistent", createMockUi());
    const harness = installWrappedAgent(controller);
    try {
      const fetchImpl = (async () => new Response("{}", { status: 200 })) as typeof fetch;
      const call = harness.callStream({ api: "openai-completions", provider: "fixture", id: "m" }, fetchImpl);
      const wait = call.options?.providerRetryWait as (
        delayMs: number,
        signal?: AbortSignal
      ) => Promise<void>;
      expect(typeof wait).toBe("function");
      const started = Date.now();
      await expect(wait(5000)).rejects.toThrow("HTTP 503 provider transport retry deferred to PVP");
      expect(Date.now() - started).toBeLessThan(200);

      const aborted = new AbortController();
      aborted.abort(new Error("cancelled"));
      await expect(wait(5000, aborted.signal)).rejects.toThrow("cancelled");

      const cursor = harness.callStream({ api: "cursor-agent", provider: "cursor", id: "m" }, fetchImpl);
      const cursorWait = cursor.options?.providerRetryWait as (delayMs: number) => Promise<void>;
      await expect(cursorWait(500)).rejects.toThrow("HTTP 503 provider transport retry deferred to PVP");
    } finally {
      harness.cleanup();
    }
  });


  it("leaves provider transport retry policy untouched while PVP is off", async () => {
    const controller = new PvpController();
    const harness = installWrappedAgent(controller);
    try {
      const { options } = harness.callStream({ api: "openai-completions" }, (async () =>
        new Response("unavailable", { status: 503 })) as typeof fetch);
      expect(options?.maxHttpAttempts).toBeUndefined();
      expect(options?.providerRetryWait).toBeUndefined();
      expect(options?.signal).toBeUndefined();
      const fetchImpl = options?.fetch as typeof fetch;
      const response = await fetchImpl("http://fixture.test/v1/chat", {});
      expect(response.status).toBe(503);
    } finally {
      harness.cleanup();
    }
  });
});
