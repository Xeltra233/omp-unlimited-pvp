import * as sdk from "@oh-my-pi/pi-coding-agent";
import { findScopedSettings, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgRetryEnabled, cfgRetryMaxRetries } from "@oh-my-pi/pi-coding-agent/session/settings";
import type { SettingsLike } from "./settings-guard.js";

/** The CLI exposes its own scoped SettingsManager through the extension loader.
 * Direct SDK factories instead share the runner's config/settings module. */
export function sessionSettings(cwd: string): sdk.Settings | undefined {
  const host = sdk as typeof sdk & { SettingsManager?: { create(cwd: string): sdk.Settings } };
  return host.SettingsManager?.create(cwd) ?? findScopedSettings(cwd);
}

// A bundled CLI can use a different registry from the extension's subpath
// imports. Never index its value cache with a slot from that other registry.
const limit = {
  id: cfgRetryMaxRetries.id,
  segments: cfgRetryMaxRetries.segments,
  definition: cfgRetryMaxRetries.definition,
  slot: -1,
  assertWritable: (value: unknown) => cfgRetryMaxRetries.assertWritable(value),
  get: (scope: sdk.Settings) => scope.rawValue(cfgRetryMaxRetries) ?? cfgRetryMaxRetries.definition.default,
};

export function adaptSettings(scope: sdk.Settings): SettingsLike {
  if ("override" in scope && "clearOverride" in scope) return scope as unknown as SettingsLike;
  const handle = scope instanceof Settings ? cfgRetryMaxRetries : limit as unknown as typeof cfgRetryMaxRetries;
  return {
    override: (_, value) => scope.writeValue(handle, value, "override"),
    clearOverride: () => scope.clearOverrideValue(handle),
    get: id => scope.rawValue(id === "retry.enabled" ? cfgRetryEnabled : cfgRetryMaxRetries),
    provenance: () => {
      const source = scope.getProvenance(cfgRetryMaxRetries);
      if (source !== "runtime") return source;
      // An inherited override belongs to the parent. Clearing ours must reveal
      // the parent's current limit, not pin its old value in the child.
      const retry = scope.overlayLayers().overrides.retry;
      return retry && typeof retry === "object" && "maxRetries" in retry ? "runtime" : "inherited";
    },
  };
}
