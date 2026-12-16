import { adaptSettings } from "./settings-compat.js";

export interface SettingsLike {
  override<P extends string>(path: P, value: unknown): void;
  clearOverride(path: string): void;
  get?(path: string): unknown;
  /** Where the effective value comes from: the SDK reports a taken runtime override as `runtime`. */
  provenance?(path: string): string | undefined;
}

/** Retry knobs PVP pins for immediate in-place retries. */
const RETRY_OVERRIDES: Array<[string, unknown]> = [
  ["retry.enabled", true],
  ["retry.maxRetries", 999999],
  ["retry.baseDelayMs", 0],
  ["retry.maxDelayMs", 0],
];

/** Native model-fallback knobs; only pinned while interception is enabled. */
const FALLBACK_OVERRIDES: Array<[string, unknown]> = [
  ["retry.modelFallback", false],
  ["retry.fallbackChains", {}],
];

const ALL_OVERRIDES: Array<[string, unknown]> = [...RETRY_OVERRIDES, ...FALLBACK_OVERRIDES];
const ALL_OVERRIDE_IDS: string[] = ALL_OVERRIDES.map(([id]) => id);
const FALLBACK_OVERRIDE_IDS: string[] = FALLBACK_OVERRIDES.map(([id]) => id);
/**
 * Applies runtime retry overrides on the *live session's* settings instance.
 * The namespace-level settings object is a different instance in the bundled
 * CLI, so the scope must be supplied explicitly once the real session is seen.
 */
export class SettingsGuard {
  private customSettings?: SettingsLike;
  private scope?: unknown;
  private overridesApplied: boolean = false;
  /** Override ids this guard itself wrote, so pre-existing runtime overrides stay untouched. */
  private appliedIds = new Set<string>();
  constructor(customSettings?: SettingsLike) {
    this.customSettings = customSettings;
  }

  /** Bind to a real session settings scope (or an explicit adapter in tests). */
  prepare(scope?: unknown): void {
    if (scope === undefined) return;
    if (this.customSettings === undefined || this.scope !== scope) {
      this.scope = scope;
      this.customSettings = adaptSettings(scope);
      this.prepareError = undefined;
    }
  }

  prepareError: string | undefined = undefined;
  overrideError: string | undefined = undefined;

  /**
   * True once a live session settings scope has been supplied. Before that the
   * guard cannot touch anything: the bundled CLI keeps the session's settings
   * instance separate from the namespace-level `settings`, and only a live
   * prompt reveals it. Enabling PVP earlier must defer, not fail.
   */
  get hasScope(): boolean {
    return this.scope !== undefined;
  }

  private resolveSettings(): SettingsLike | undefined {
    if (this.customSettings === undefined && this.scope !== undefined) {
      try {
        this.prepare(this.scope);
      } catch (error) {
        this.prepareError = error instanceof Error ? error.message : String(error);
      }
    }
    return this.customSettings;
  }

  /**
   * Write the retry overrides, then prove each one landed by reading the
   * effective value back from the instance. A write that only reached a value
   * cache nobody reads would still report `applied`, which is the false
   * success this readback exists to reject.
   *
   * `interceptFallback` defaults to true (PVP locks the current model). When
   * false, only PVP's own fallback overrides are cleared and the host's native
   * fallback chains/settings stay in charge.
   */
  applyOverrides(options: { interceptFallback?: boolean } = {}): boolean {
    const interceptFallback = options.interceptFallback !== false;
    const s = this.resolveSettings();
    if (!s) return false;

    const desired = interceptFallback ? ALL_OVERRIDES : RETRY_OVERRIDES;
    const desiredIds = new Set(desired.map(([id]) => id));
    const clearIds = FALLBACK_OVERRIDE_IDS.filter(id => !desiredIds.has(id) && this.appliedIds.has(id));

    try {
      for (const id of clearIds) {
        s.clearOverride(id);
        this.appliedIds.delete(id);
      }
      for (const [id, value] of desired) {
        s.override(id, value);
        this.appliedIds.add(id);
      }
    } catch (error) {
      this.overrideError = error instanceof Error ? error.message : String(error);
      return false;
    }

    const unproven = [
      ...desired.map(([id]) => id).filter(id => !this.isOverrideEffective(s, id)),
      ...clearIds.filter(id => this.isOverrideEffective(s, id)),
    ];
    if (unproven.length > 0) {
      this.overrideError = `readback did not confirm override: ${unproven.join(", ")}`;
      return false;
    }
    this.overrideError = undefined;
    this.overridesApplied = true;
    return true;
  }

  /** Backward-compatible default: retry tuning plus native fallback interception. */
  applyAntiFallbackOverrides(): boolean {
    return this.applyOverrides({ interceptFallback: true });
  }

  /** An override is effective only when the instance reports the real `runtime` source. */
  private isOverrideEffective(s: SettingsLike, id: string): boolean {
    if (!s.provenance) return false;
    try {
      return s.provenance(id) === "runtime";
    } catch {
      return false;
    }
  }

  /** Restore every knob to whatever the host had before PVP touched it. */
  clearAntiFallbackOverrides(): boolean {
    const s = this.resolveSettings();
    if (!s) return false;

    try {
      for (const id of ALL_OVERRIDE_IDS) s.clearOverride(id);
      this.appliedIds.clear();
      this.overridesApplied = false;
      return true;
    } catch {
      return false;
    }
  }

  get isApplied(): boolean {
    return this.overridesApplied;
  }
}
