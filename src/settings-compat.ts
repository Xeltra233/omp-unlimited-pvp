import type { SettingsLike } from "./settings-guard.js";
import {
  cfgRetryEnabled,
  cfgRetryMaxRetries,
  cfgRetryBaseDelayMs,
  cfgRetryMaxDelayMs,
  cfgRetryModelFallback,
  cfgRetryFallbackChains,
} from "@oh-my-pi/pi-coding-agent/session/settings";

/**
 * Real registry settings used by OMP's retry pipeline. These are the genuine
 * `Setting` objects from the SDK (not synthesised stand-ins): their `segments`
 * and `slot` are the ones the live Settings instance reads from its layers and
 * value cache. A hand-built handle with a made-up slot writes to a cache entry
 * nobody reads and was the cause of the previous false "applied" result.
 */
const GENUINE_HANDLES: Record<string, unknown> = {
  "retry.enabled": cfgRetryEnabled,
  "retry.maxRetries": cfgRetryMaxRetries,
  "retry.baseDelayMs": cfgRetryBaseDelayMs,
  "retry.maxDelayMs": cfgRetryMaxDelayMs,
  "retry.modelFallback": cfgRetryModelFallback,
  "retry.fallbackChains": cfgRetryFallbackChains,
};

/**
 * Status-line handles come from the host's own settings module when it exports
 * them; the `status` segment only exists in those OMP builds. Older hosts keep
 * the hook-status row below the status line unchanged.
 */
const STATUS_LINE_EXPORT_NAMES: Record<string, string> = {
  "statusLine.preset": "cfgStatusLinePreset",
  "statusLine.leftSegments": "cfgStatusLineLeftSegments",
  "statusLine.rightSegments": "cfgStatusLineRightSegments",
  "statusLine.separator": "cfgStatusLineSeparator",
  "statusLine.segmentOptions": "cfgStatusLineSegmentOptions",
  "statusLine.showHookStatus": "cfgStatusLineShowHookStatus",
};

const STATUS_LINE_HANDLES: Record<string, unknown> = {};
try {
  const mod = (await import("@oh-my-pi/pi-coding-agent/modes/settings")) as Record<string, unknown>;
  for (const [id, exportName] of Object.entries(STATUS_LINE_EXPORT_NAMES)) {
    const handle = mod[exportName];
    if (handle !== undefined) STATUS_LINE_HANDLES[id] = handle;
  }
} catch {
  // Host build predates the dedicated status-line setting handles.
}

const ALL_HANDLES: Record<string, unknown> = { ...GENUINE_HANDLES, ...STATUS_LINE_HANDLES };

export function availableSettingIds(): ReadonlySet<string> {
  return new Set(Object.keys(ALL_HANDLES));
}

export interface SettingsInstanceLike {
  writeValue(handle: unknown, value: unknown, layer: "global" | "override"): void;
  clearOverrideValue(handle: unknown): void;
  rawValue?(handle: unknown): unknown;
  getProvenance?(handle: unknown): string;
  /** Host instances index their memoized handle reads by registry slot. */
  valueCache?: unknown;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function genuineHandle(id: string): unknown {
  const handle = ALL_HANDLES[id];
  if (!handle) throw new Error(`Unsupported OMP setting: ${id}`);
  return handle;
}

const STATUS_LINE_PRESET_VALUES = new Set(["default", "minimal", "compact", "full", "nerd", "ascii", "custom"]);
const STATUS_LINE_SEPARATOR_VALUES = new Set([
  "powerline",
  "powerline-thin",
  "slash",
  "pipe",
  "block",
  "none",
  "ascii",
]);
const STATUS_LINE_CONTEXT_LINE_VALUES = new Set(["off", "percentage", "annotated", "embedded"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string");
}

function isLeafCacheEntry(entry: unknown): entry is { inputs: unknown[]; value: unknown } {
  if (!isRecord(entry)) return false;
  return Array.isArray(entry.inputs) && entry.inputs.length === 1 && "value" in entry;
}

/**
 * Locate the host registry's slot for `statusLine.preset`. OMP registers the
 * ten status-line settings consecutively (`preset`, `separator`,
 * `contextLine`, three booleans, `showHookStatus`, `leftSegments`,
 * `rightSegments`, `segmentOptions`), so the cached leaf values identify the
 * window without importing the host's private registry. Notifying a host slot
 * is what makes the live status line call `reloadSettings()`.
 */
function findStatusLineHostSlot(scope: SettingsInstanceLike): number | undefined {
  const cache = scope.valueCache;
  if (!Array.isArray(cache)) return undefined;
  for (let i = 0; i + 9 < cache.length; i++) {
    const preset = cache[i];
    const separator = cache[i + 1];
    const contextLine = cache[i + 2];
    const sessionAccent = cache[i + 3];
    const transparent = cache[i + 4];
    const compactThinking = cache[i + 5];
    const showHookStatus = cache[i + 6];
    const leftSegments = cache[i + 7];
    const rightSegments = cache[i + 8];
    const segmentOptions = cache[i + 9];
    if (
      !isLeafCacheEntry(preset) ||
      !isLeafCacheEntry(separator) ||
      !isLeafCacheEntry(contextLine) ||
      !isLeafCacheEntry(sessionAccent) ||
      !isLeafCacheEntry(transparent) ||
      !isLeafCacheEntry(compactThinking) ||
      !isLeafCacheEntry(showHookStatus) ||
      !isLeafCacheEntry(leftSegments) ||
      !isLeafCacheEntry(rightSegments) ||
      !isLeafCacheEntry(segmentOptions)
    ) {
      continue;
    }
    if (
      typeof preset.value !== "string" ||
      !STATUS_LINE_PRESET_VALUES.has(preset.value) ||
      typeof separator.value !== "string" ||
      !STATUS_LINE_SEPARATOR_VALUES.has(separator.value) ||
      typeof contextLine.value !== "string" ||
      !STATUS_LINE_CONTEXT_LINE_VALUES.has(contextLine.value) ||
      typeof sessionAccent.value !== "boolean" ||
      typeof transparent.value !== "boolean" ||
      typeof compactThinking.value !== "boolean" ||
      typeof showHookStatus.value !== "boolean" ||
      !isStringArray(leftSegments.value) ||
      !isStringArray(rightSegments.value) ||
      !isRecord(segmentOptions.value)
    ) {
      continue;
    }
    return i;
  }
  return undefined;
}

/**
 * Wrap a genuine setting handle so writes through the host Settings instance
 * never touch its value cache: this plugin may be running against a separate
 * copy of the SDK registry, whose slot numbers collide with the host's. The
 * handle's `get` resolves the raw layer value plus the schema default directly;
 * `slot` is the host's status-line slot for notifying writes (or `-1` to avoid
 * disturbing unrelated host listeners).
 */
function createAdapterHandle(handle: unknown, slot: number): unknown {
  const genuine = handle as {
    id?: unknown;
    segments?: unknown;
    definition?: { default?: unknown };
    assertWritable?: unknown;
    accepts?: unknown;
    get?: unknown;
  };
  if (typeof genuine.assertWritable !== "function") return undefined;
  const assertWritable = genuine.assertWritable as (value: unknown) => void;
  const accepts =
    typeof genuine.accepts === "function"
      ? (genuine.accepts as (value: unknown) => boolean)
      : undefined;
  const defaultClone = (): unknown => {
    const value = genuine.definition?.default;
    return typeof value === "object" && value !== null ? structuredClone(value) : value;
  };
  return {
    id: genuine.id,
    segments: genuine.segments,
    definition: genuine.definition,
    slot,
    assertWritable: (value: unknown) => assertWritable.call(handle, value),
    get: (scope: unknown) => {
      const raw = (scope as Partial<SettingsInstanceLike> | undefined)?.rawValue?.(handle);
      if (raw === undefined || raw === null) return defaultClone();
      if (accepts && !accepts.call(handle, raw)) return defaultClone();
      return raw;
    },
  };
}

/**
 * Adapt the real session's Settings instance to the override interface used by
 * SettingsGuard. `scope` must be the session's own settings object
 * (`session.settings`), never the namespace-level `pi.pi.settings`: the two are
 * distinct instances in the bundled CLI.
 */
export function createInstanceSettingsAdapter(scope: SettingsInstanceLike): SettingsLike {
  let hostSlot: number | undefined;
  const resolveHostSlot = (): number | undefined => {
    if (hostSlot !== undefined) return hostSlot;
    hostSlot = findStatusLineHostSlot(scope);
    return hostSlot;
  };
  const writeWith = (id: string, value: unknown, slot: number): void => {
    const handle = createAdapterHandle(genuineHandle(id), slot);
    if (handle === undefined) {
      scope.writeValue(genuineHandle(id), value, "override");
      return;
    }
    scope.writeValue(handle, value, "override");
  };
  const clearWith = (id: string, slot: number): void => {
    const handle = createAdapterHandle(genuineHandle(id), slot);
    if (handle === undefined) {
      scope.clearOverrideValue(genuineHandle(id));
      return;
    }
    scope.clearOverrideValue(handle);
  };
  return {
    override: (id, value) => writeWith(id, value, -1),
    clearOverride: id => clearWith(id, -1),
    overrideNotifying: (id, value) => writeWith(id, value, resolveHostSlot() ?? -1),
    clearOverrideNotifying: id => clearWith(id, resolveHostSlot() ?? -1),
    get: id => {
      try {
        return scope.rawValue?.(genuineHandle(id));
      } catch {
        return undefined;
      }
    },
    provenance: id => {
      try {
        return scope.getProvenance?.(genuineHandle(id));
      } catch {
        return undefined;
      }
    },
  };
}

/**
 * Resolve the adapter for the supplied live scope. Legacy dotted-path settings
 * are still honoured when present; otherwise the genuine-handle instance API
 * is used. No module-level singleton is consulted.
 */
export function adaptSettings(scope: unknown): SettingsLike {
  const legacy = scope as Partial<SettingsLike> | undefined;
  if (typeof legacy?.override === "function" && typeof legacy?.clearOverride === "function") {
    return legacy as SettingsLike;
  }
  const instance = scope as Partial<SettingsInstanceLike> | undefined;
  if (typeof instance?.writeValue !== "function" || typeof instance?.clearOverrideValue !== "function") {
    throw new Error("live session settings instance unavailable");
  }
  return createInstanceSettingsAdapter(instance as SettingsInstanceLike);
}

export { errorText };
