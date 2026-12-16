import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { formatPvpStatus, getPvpArgumentCompletions, PvpController, PVP_STATUS_KEY } from "./pvp-controller.js";
import { sessionSettings } from "./settings-compat.js";
import { SettingsGuard } from "./settings-guard.js";

export default function pvpExtension(pi: ExtensionAPI): void {
  const guard = new SettingsGuard();
  const controller = new PvpController(guard);

  pi.registerCommand("pvp", {
    description: "Increase OMP's native retry budget (/pvp, /pvp on, /pvp <n>, /pvp off)",
    getArgumentCompletions: getPvpArgumentCompletions,
    handler: async (args, ctx) => {
      if (!controller.enabled && args.trim().toLowerCase() !== "off") {
        guard.prepare(sessionSettings(ctx.cwd));
      }
      controller.handleCommand(args, ctx);
    },
  });

  pi.on("before_agent_start", (_event, ctx) => controller.handleNewPrompt(ctx.ui));
  pi.on("auto_retry_start", (event, ctx) => controller.recordNativeRetryAttempt(event.attempt, ctx.ui));
  pi.on("turn_end", (event, ctx) => controller.handleTurnEnd(event.message, ctx.ui));
  pi.on("session_shutdown", (_event, ctx) => controller.cleanup(ctx.ui));
}

export { formatPvpStatus, getPvpArgumentCompletions, PvpController, PVP_STATUS_KEY, SettingsGuard };
export type { PvpAgentMessage, PvpCommandContext, PvpMode, PvpTheme, PvpUi } from "./pvp-controller.js";
export type { SettingsLike } from "./settings-guard.js";

