import type { ExtensionUIContext, TurnEndEvent } from "@oh-my-pi/pi-coding-agent";
import type { SettingsLike } from "./settings-guard.js";
import { PVP_RETRY_LIMIT, SettingsGuard } from "./settings-guard.js";

export const PVP_STATUS_KEY = "omp-unlimited-pvp";
export type PvpMode = "off" | "persistent" | "limited";
export type PvpAgentMessage = TurnEndEvent["message"];
export type PvpTheme = Pick<ExtensionUIContext["theme"], "fg">;

export type PvpUi = Pick<ExtensionUIContext, "notify" | "setStatus"> & {
  theme?: PvpTheme;
};
export type PvpCommandContext = { ui: PvpUi };

const PVP_ARGUMENT_COMPLETIONS = ["on", "off"] as const;

export function formatPvpStatus(
  mode: Exclude<PvpMode, "off">,
  attemptCount: number = 0,
  theme?: PvpTheme,
  successTarget?: number,
  successCount: number = 0
): string {
  const label = mode === "persistent" ? "pvp on" : `pvp ${successTarget ?? 0}`;
  let status = theme ? theme.fg("muted", label) : label;
  if (mode === "limited" && successCount > 0) {
    const progress = `(${successCount}/${successTarget ?? 0})`;
    status += ` ${theme ? theme.fg("dim", progress) : progress}`;
  }
  if (attemptCount > 0) {
    const retryCount = `(第 ${attemptCount} 次重试)`;
    status += ` ${theme ? theme.fg("dim", retryCount) : retryCount}`;
  }
  return status;
}

/**
 * PVP changes only the native retry count.
 * OMP owns request execution, retry timing, provider fallback, and cancellation.
 */
export class PvpController {
  private mode: PvpMode = "off";
  private successTarget: number | undefined;
  private successCount = 0;
  private attemptCount = 0;
  private readonly settingsGuard: SettingsGuard;
  private activeUi: PvpUi | undefined;

  constructor(settings?: SettingsLike | SettingsGuard) {
    this.settingsGuard = settings instanceof SettingsGuard ? settings : new SettingsGuard(settings);
  }

  get currentMode(): PvpMode {
    return this.mode;
  }

  get currentSuccessTarget(): number | undefined {
    return this.successTarget;
  }

  get currentSuccessCount(): number {
    return this.successCount;
  }

  get enabled(): boolean {
    return this.mode !== "off";
  }

  get currentAttempt(): number {
    return this.attemptCount;
  }

  get isNativeRetryBudgetApplied(): boolean {
    return this.settingsGuard.isApplied;
  }

  updateUi(ui?: PvpUi): void {
    const targetUi = ui ?? this.activeUi;
    if (!targetUi) return;
    this.activeUi = targetUi;

    if (this.mode === "off") {
      targetUi.setStatus(PVP_STATUS_KEY, undefined);
      return;
    }

    targetUi.setStatus(
      PVP_STATUS_KEY,
      formatPvpStatus(this.mode, this.attemptCount, targetUi.theme, this.successTarget, this.successCount)
    );
  }

  enable(mode: Exclude<PvpMode, "off">, ui?: PvpUi, successTarget?: number): boolean {
    if (!this.settingsGuard.applyOverrides()) {
      (ui ?? this.activeUi)?.notify("PVP：无法提高当前会话的原生重试上限", "warning");
      return false;
    }
    this.mode = mode;
    this.successTarget = mode === "limited" ? successTarget : undefined;
    this.successCount = 0;
    this.attemptCount = 0;
    if (ui) this.activeUi = ui;

    this.updateUi(ui);
    if (this.settingsGuard.retryDisabled) {
      (ui ?? this.activeUi)?.notify("OMP 已关闭原生重试，提高次数不会启用重试", "warning");
    }
    return true;
  }

  disable(ui?: PvpUi): boolean {
    if (!this.settingsGuard.clearOverrides()) {
      (ui ?? this.activeUi)?.notify("PVP：未能恢复原生重试上限", "warning");
      return false;
    }
    this.mode = "off";
    this.successTarget = undefined;
    this.successCount = 0;
    this.attemptCount = 0;
    if (ui) this.activeUi = ui;
    this.updateUi(ui);
    return true;
  }

  /** Mirror OMP's auto_retry_start event; this observes the native attempt only. */
  recordNativeRetryAttempt(attempt: number, ui?: PvpUi): void {
    if (!this.enabled) return;
    this.attemptCount = attempt;
    if (ui) this.activeUi = ui;
    this.updateUi(ui);
  }

  handleNewPrompt(ui?: PvpUi): void {
    if (ui) this.activeUi = ui;
    if (this.attemptCount === 0) return;
    this.attemptCount = 0;
    if (this.enabled) this.updateUi(ui);
  }

  handleTurnEnd(message: PvpAgentMessage, ui?: PvpUi): void {
    if (!this.enabled || message.role !== "assistant") return;
    const stopReason = message.stopReason;

    if (stopReason === "aborted") {
      this.attemptCount = 0;
      this.updateUi(ui);
      return;
    }
    if (stopReason === "stop" || stopReason === "length") this.handleSuccess(ui);
  }

  private handleSuccess(ui?: PvpUi): void {
    this.attemptCount = 0;
    if (this.mode === "limited") {
      this.successCount++;
      if (this.successTarget !== undefined && this.successCount >= this.successTarget) {
        const completed = this.successCount;
        if (this.disable(ui)) (ui ?? this.activeUi)?.notify(`PVP OFF（已达 ${completed} 次成功）`, "info");
        return;
      }
    }
    this.updateUi(ui);
  }

  handleCommand(args: string, ctx: PvpCommandContext): void {
    this.activeUi = ctx.ui;
    const command = args.trim().toLowerCase();
    if (command === "" || command === "on") {
      if (this.enable("persistent", ctx.ui)) ctx.ui.notify("PVP ON", "info");
      return;
    }

    if (/^\d+$/.test(command)) {
      const target = Number(command);
      if (Number.isSafeInteger(target) && target >= 1 && target <= PVP_RETRY_LIMIT) {
        if (this.enable("limited", ctx.ui, target)) ctx.ui.notify(`PVP ${target}`, "info");
        return;
      }
    }

    if (command === "off") {
      if (this.disable(ctx.ui)) ctx.ui.notify("PVP OFF", "info");
      return;
    }

    ctx.ui.notify("用法：/pvp、/pvp on、/pvp <n>（n 次成功后自动关闭）或 /pvp off", "warning");
  }

  cleanup(ui?: PvpUi): void {
    this.disable(ui);
  }
}

export function getPvpArgumentCompletions(prefix: string): Array<{ value: string; label: string }> | null {
  const normalizedPrefix = prefix.trim().toLowerCase();
  const values = PVP_ARGUMENT_COMPLETIONS.filter(value => value.startsWith(normalizedPrefix));
  return values.length > 0 ? values.map(value => ({ value, label: value })) : null;
}
