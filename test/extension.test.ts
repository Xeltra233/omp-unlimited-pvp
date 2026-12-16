import { describe, expect, it, mock } from "bun:test";
import {
  AgentSession,
  Settings,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionCommandContext,
} from "@oh-my-pi/pi-coding-agent";
import pvpExtension, { PVP_STATUS_KEY } from "../src/index.js";
import { SettingsGuard } from "../src/settings-guard.js";
import { withActiveSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgRetry, cfgRetryFallbackChains, cfgRetryMaxRetries } from "@oh-my-pi/pi-coding-agent/session/settings";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

interface TestCommand {
  handler(args: string, context: ExtensionCommandContext): unknown;
}

function createMockExtensionApi(): {
  api: ExtensionAPI;
  handlers: Map<string, Handler[]>;
  commands: Map<string, TestCommand>;
  sentMessages: unknown[];
  sentCustomMessages: unknown[];
} {
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, TestCommand>();
  const sentMessages: unknown[] = [];
  const sentCustomMessages: unknown[] = [];
  const api = {
    on(event: string, handler: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerCommand(name: string, options: TestCommand) { commands.set(name, options); },
    sendUserMessage(message: unknown) { sentMessages.push(message); },
    sendMessage(message: unknown) { sentCustomMessages.push(message); },
  } as unknown as ExtensionAPI;
  return { api, handlers, commands, sentMessages, sentCustomMessages };
}

function createMockContext(): ExtensionCommandContext & {
  statuses: Record<string, string | undefined>;
  notifications: Array<{ msg: string; type?: string }>;
} {
  const statuses: Record<string, string | undefined> = {};
  const notifications: Array<{ msg: string; type?: string }> = [];
  const ui = {
    setStatus: mock((key: string, value: string | undefined) => { statuses[key] = value; }),
    setWidget: mock(() => {}),
    notify: mock((msg: string, type?: string) => { notifications.push({ msg, type }); }),
    select: mock(async () => undefined),
    confirm: mock(async () => true),
    input: mock(async () => undefined),
  };
  return { cwd: process.cwd(), ui, statuses, notifications } as unknown as ExtensionCommandContext & {
    statuses: Record<string, string | undefined>;
    notifications: Array<{ msg: string; type?: string }>;
  };
}

describe("native PVP extension behavior", () => {
  it("raises the invoking session's budget without touching another session or the prompt", async () => {
    const { api, handlers, commands } = createMockExtensionApi();
    const originalPrompt = AgentSession.prototype.prompt;
    const settings = Settings.isolated({ "retry.maxRetries": 3 });
    const other = Settings.isolated({ "retry.maxRetries": 7 });
    const ctx = createMockContext();
    pvpExtension(api);
    await withActiveSettings(settings, () => commands.get("pvp")!.handler("on", ctx));
    expect(cfgRetryMaxRetries.get(settings)).toBe(999999);
    expect(cfgRetryMaxRetries.get(other)).toBe(7);
    expect(AgentSession.prototype.prompt).toBe(originalPrompt);
    handlers.get("session_shutdown")![0]!({ type: "session_shutdown" }, ctx);
    expect(cfgRetryMaxRetries.get(settings)).toBe(3);
  });

  it("mirrors native retry-start events without dispatching another retry", async () => {
    const { api, handlers, commands, sentMessages, sentCustomMessages } = createMockExtensionApi();
    pvpExtension(api);
    const context = createMockContext();
    await withActiveSettings(Settings.isolated(), () => commands.get("pvp")!.handler("2", context));
    const autoRetryStart = handlers.get("auto_retry_start")![0];
    const turnEnd = handlers.get("turn_end")![0];

    turnEnd({ type: "turn_end", message: { role: "assistant", stopReason: "error", errorMessage: "503" } }, context as unknown as ExtensionContext);
    expect(sentMessages).toHaveLength(0);
    expect(sentCustomMessages).toHaveLength(0);

    autoRetryStart({ type: "auto_retry_start", attempt: 1, maxAttempts: 999999, delayMs: 500, errorMessage: "503" }, context);
    expect(context.statuses[PVP_STATUS_KEY]).toBe("pvp 2 (第 1 次重试)");
    expect(context.notifications.map(entry => entry.msg)).toEqual(["PVP 2"]);

    turnEnd({ type: "turn_end", message: { role: "assistant", stopReason: "stop" } }, context as any);
    expect(context.statuses[PVP_STATUS_KEY]).toBe("pvp 2 (1/2)");
    turnEnd({ type: "turn_end", message: { role: "assistant", stopReason: "stop" } }, context as any);
    expect(context.statuses[PVP_STATUS_KEY]).toBeUndefined();
    expect(context.notifications.at(-1)?.msg).toBe("PVP OFF（已达 2 次成功）");
    expect(sentMessages).toHaveLength(0);
    expect(sentCustomMessages).toHaveLength(0);
  });

  it("does not enable disabled retries or replace the fallback chain", async () => {
    const settings = Settings.isolated({
      "retry.enabled": false, "retry.baseDelayMs": 375, "retry.maxDelayMs": 6000,
      "retry.modelFallback": true, "retry.fallbackChains": { default: ["backup/model"] },
    });
    const before = cfgRetry.get(settings);
    const layers = settings.overlayLayers();
    const { api, commands } = createMockExtensionApi();
    pvpExtension(api);
    const ctx = createMockContext();
    const command = commands.get("pvp")!;
    await withActiveSettings(settings, () => command.handler("", ctx));
    expect(cfgRetry.get(settings)).toEqual({ ...before, maxRetries: 999999 });
    expect(cfgRetryFallbackChains.get(settings)).toEqual({ default: ["backup/model"] });
    expect(ctx.notifications.some(n => n.type === "warning" && n.msg.includes("关闭"))).toBe(true);
    await withActiveSettings(settings, () => command.handler("off", ctx));
    expect(settings.overlayLayers()).toEqual(layers);
    expect(settings.getProvenance(cfgRetryMaxRetries)).toBe("default");
  });

  it("releases an inherited limit on disable without pinning the old parent value", async () => {
    const parent = Settings.isolated({ "retry.maxRetries": 3 });
    const child = parent.overlay({});
    const { api, commands } = createMockExtensionApi();
    pvpExtension(api);
    const ctx = createMockContext();
    await withActiveSettings(child, () => commands.get("pvp")!.handler("on", ctx));
    expect(cfgRetryMaxRetries.get(child)).toBe(999999);
    expect(cfgRetryMaxRetries.get(parent)).toBe(3);
    cfgRetryMaxRetries.override(parent, 8);
    await withActiveSettings(child, () => commands.get("pvp")!.handler("off", ctx));
    expect(cfgRetryMaxRetries.get(child)).toBe(8);
  });

  it("restores an existing runtime retry override rather than clearing it", () => {
    const overrides: Record<string, unknown> = { "retry.enabled": false, "retry.maxRetries": 7 };
    const settings = {
      override(path: string, value: unknown) { overrides[path] = value; },
      clearOverride(path: string) { delete overrides[path]; },
      get(path: string) { return overrides[path]; },
      provenance(path: string) { return path in overrides ? "runtime" : "default"; },
    };
    const guard = new SettingsGuard(settings);

    expect(guard.applyOverrides()).toBe(true);
    expect(overrides["retry.maxRetries"]).toBe(999999);
    expect(guard.clearOverrides()).toBe(true);
    expect(overrides).toEqual({ "retry.enabled": false, "retry.maxRetries": 7 });
  });
});
