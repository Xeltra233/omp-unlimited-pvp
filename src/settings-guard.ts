import type { Settings } from "@oh-my-pi/pi-coding-agent";
import { adaptSettings } from "./settings-compat.js";

export const PVP_RETRY_LIMIT = 999999;
const KEY = "retry.maxRetries";

export interface SettingsLike {
  override(path: typeof KEY, value: number): void;
  clearOverride(path: typeof KEY): void;
  get(path: typeof KEY | "retry.enabled"): unknown;
  provenance(path: typeof KEY): string | undefined;
}

/** Own only the temporary maxRetries override, never the retry policy. */
export class SettingsGuard {
  private baseline?: { override?: number };
  private applied = false;
  retryDisabled = false;

  constructor(private settings?: SettingsLike) {}

  prepare(scope?: Settings): void {
    if (!this.applied) this.settings = scope && adaptSettings(scope);
  }

  applyOverrides(): boolean {
    const settings = this.settings;
    if (!settings) return false;
    try {
      this.retryDisabled = settings.get("retry.enabled") === false;
      const current = settings.get(KEY);
      if (typeof current === "number" && current >= PVP_RETRY_LIMIT) {
        this.applied = true;
        return true;
      }
      const source = settings.provenance(KEY);
      if (source === undefined || (source === "runtime" && typeof current !== "number")) return false;
      this.baseline = { override: source === "runtime" && typeof current === "number" ? current : undefined };
      settings.override(KEY, PVP_RETRY_LIMIT);
      if (settings.get(KEY) !== PVP_RETRY_LIMIT) {
        this.clearOverrides();
        return false;
      }
      this.applied = true;
      return true;
    } catch {
      this.clearOverrides();
      return false;
    }
  }

  clearOverrides(): boolean {
    try {
      // Leave a newer host or user override alone.
      if (this.baseline && this.settings && this.settings.get(KEY) === PVP_RETRY_LIMIT) {
        if (this.baseline.override !== undefined) this.settings.override(KEY, this.baseline.override);
        else this.settings.clearOverride(KEY);
        if (this.settings.get(KEY) === PVP_RETRY_LIMIT && this.settings.provenance(KEY) === "runtime") return false;
      }
      this.baseline = undefined;
      this.applied = false;
      return true;
    } catch {
      return false;
    }
  }

  get isApplied(): boolean {
    return this.applied;
  }
}
