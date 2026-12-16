import type { SettingsLike } from "./settings-guard.js";

/**
 * OMP status-line presets snapshot (19.x). Only used while PVP temporarily
 * switches the in-memory status line to the `custom` preset so the native
 * `status` segment can render the PVP hook status beside native mode badges
 * like `/vibe`. The user's persisted configuration is never written.
 */
interface StatusLinePresetSnapshot {
  readonly left: readonly string[];
  readonly right: readonly string[];
  readonly separator: string;
  readonly options: Record<string, Record<string, unknown>>;
}

const PRESETS: Record<string, StatusLinePresetSnapshot> = {
  default: {
    left: ["pi", "vim", "model", "mode", "collab", "stream", "path", "git", "pr", "context_pct", "cost"],
    right: ["session_name"],
    separator: "powerline-thin",
    options: {
      model: { showThinkingLevel: true },
      path: { abbreviate: true, maxLength: 40, stripWorkPrefix: true },
      git: { showBranch: true, showStaged: true, showUnstaged: true, showUntracked: true },
    },
  },
  minimal: {
    left: ["vim", "path", "git"],
    right: ["session_name", "mode", "context_pct"],
    separator: "slash",
    options: {
      path: { abbreviate: true, maxLength: 30 },
      git: { showBranch: true, showStaged: false, showUnstaged: false, showUntracked: false },
    },
  },
  compact: {
    left: ["vim", "model", "mode", "git", "pr"],
    right: ["session_name", "cost", "context_pct"],
    separator: "powerline-thin",
    options: {
      model: { showThinkingLevel: false },
      git: { showBranch: true, showStaged: true, showUnstaged: true, showUntracked: false },
    },
  },
  full: {
    left: ["pi", "vim", "hostname", "model", "mode", "path", "git", "pr", "subagents"],
    right: [
      "session_name",
      "cache_hit",
      "token_in",
      "token_out",
      "token_rate",
      "cache_read",
      "cache",
      "usage",
      "cost",
      "context_pct",
      "time_spent",
      "time",
    ],
    separator: "powerline",
    options: {
      model: { showThinkingLevel: true },
      path: { abbreviate: true, maxLength: 50 },
      git: { showBranch: true, showStaged: true, showUnstaged: true, showUntracked: true },
      time: { format: "24h", showSeconds: false },
    },
  },
  nerd: {
    left: ["pi", "vim", "hostname", "model", "mode", "path", "git", "pr", "session", "subagents"],
    right: [
      "session_name",
      "token_in",
      "token_out",
      "cache_read",
      "cache_write",
      "token_rate",
      "cache",
      "usage",
      "cost",
      "context_pct",
      "context_total",
      "time_spent",
      "time",
    ],
    separator: "powerline",
    options: {
      model: { showThinkingLevel: true },
      path: { abbreviate: true, maxLength: 60 },
      git: { showBranch: true, showStaged: true, showUnstaged: true, showUntracked: true },
      time: { format: "24h", showSeconds: true },
    },
  },
  ascii: {
    left: ["vim", "model", "mode", "path", "git", "pr"],
    right: ["session_name", "token_total", "cost", "context_pct"],
    separator: "ascii",
    options: {
      model: { showThinkingLevel: true },
      path: { abbreviate: true, maxLength: 40 },
      git: { showBranch: true, showStaged: true, showUnstaged: true, showUntracked: true },
    },
  },
  custom: {
    left: ["vim", "model", "mode", "path", "git", "pr"],
    right: ["session_name", "token_total", "cost", "context_pct"],
    separator: "powerline-thin",
    options: {},
  },
};

const STATUS_LINE_IDS = [
  "statusLine.preset",
  "statusLine.leftSegments",
  "statusLine.rightSegments",
  "statusLine.separator",
  "statusLine.segmentOptions",
  "statusLine.showHookStatus",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || !value.every(item => typeof item === "string")) return undefined;
  return [...value];
}

function mergeOptions(
  base: Record<string, Record<string, unknown>>,
  raw: unknown,
): Record<string, Record<string, unknown>> {
  const merged: Record<string, Record<string, unknown>> = {};
  for (const source of [base, isRecord(raw) ? raw : {}]) {
    for (const [id, value] of Object.entries(source)) {
      if (!isRecord(value)) continue;
      merged[id] = { ...(merged[id] ?? {}), ...value };
    }
  }
  return merged;
}

/** Insert `status` immediately before `anchor`; returns false when the anchor is absent. */
function insertBefore(segments: string[], anchor: string): boolean {
  const index = segments.indexOf(anchor);
  if (index < 0) return false;
  segments.splice(index, 0, "status");
  return true;
}

/** Insert `status` immediately after `anchor`; returns false when the anchor is absent. */
function insertAfter(segments: string[], anchor: string): boolean {
  const index = segments.indexOf(anchor);
  if (index < 0) return false;
  segments.splice(index + 1, 0, "status");
  return true;
}

export interface StatusLinePlanEntry {
  readonly id: string;
  readonly value: unknown;
  readonly originalValue: unknown;
  readonly originalProvenance: string | undefined;
}

/**
 * Build the session-only status-line overrides that place the PVP hook
 * status inside the native status bar next to the native mode segment
 * (where `/vibe` renders its badge). On the left side `status` goes before
 * `mode` and on the right side after it, so it outranks the mode badge when
 * the bar narrows (for example while goal mode adds its own indicator).
 *
 * Returns undefined when the host does not expose the status-line handles or
 * when the active preset is unknown, so legacy hosts keep their previous
 * hook-status behavior untouched.
 */
export function buildStatusLineOverrides(
  settings: SettingsLike,
  availableIds: ReadonlySet<string>,
): StatusLinePlanEntry[] | undefined {
  if (typeof settings.get !== "function") return undefined;
  if (
    !["statusLine.preset", "statusLine.leftSegments", "statusLine.rightSegments"].every(id => availableIds.has(id))
  ) {
    return undefined;
  }

  const read = (id: string): unknown => {
    try {
      return settings.get?.(id);
    } catch {
      return undefined;
    }
  };

  let presetId = "default";
  const rawPreset = read("statusLine.preset");
  if (typeof rawPreset === "string" && rawPreset.length > 0) presetId = rawPreset;
  const preset = PRESETS[presetId];
  if (presetId !== "custom" && !preset) return undefined;

  const rawLeft = stringArray(read("statusLine.leftSegments"));
  const rawRight = stringArray(read("statusLine.rightSegments"));
  const left = [...(presetId === "custom" ? (rawLeft ?? PRESETS.custom.left) : preset?.left ?? PRESETS.default.left)];
  const right = [
    ...(presetId === "custom" ? (rawRight ?? PRESETS.custom.right) : preset?.right ?? PRESETS.default.right),
  ];

  if (!left.includes("status") && !right.includes("status")) {
    if (!insertBefore(left, "mode") && !insertAfter(right, "mode")) {
      const piIndex = left.indexOf("pi");
      if (piIndex >= 0) left.splice(piIndex + 1, 0, "status");
      else left.unshift("status");
    }
  }

  const rawSeparator = read("statusLine.separator");
  const separator =
    typeof rawSeparator === "string" && rawSeparator.length > 0
      ? rawSeparator
      : preset?.separator ?? PRESETS.custom.separator;
  const options = mergeOptions(
    presetId === "custom" ? PRESETS.custom.options : preset?.options ?? PRESETS.default.options,
    read("statusLine.segmentOptions"),
  );

  const values: Record<string, unknown> = {
    "statusLine.preset": "custom",
    "statusLine.leftSegments": left,
    "statusLine.rightSegments": right,
    "statusLine.separator": separator,
    "statusLine.segmentOptions": options,
    "statusLine.showHookStatus": false,
  };

  const plan: StatusLinePlanEntry[] = [];
  for (const id of STATUS_LINE_IDS) {
    if (id !== "statusLine.preset" && id !== "statusLine.leftSegments" && id !== "statusLine.rightSegments") {
      if (!availableIds.has(id)) continue;
    }
    let originalProvenance: string | undefined;
    try {
      originalProvenance = settings.provenance?.(id);
    } catch {
      originalProvenance = undefined;
    }
    plan.push({
      id,
      value: values[id],
      originalValue: read(id),
      originalProvenance,
    });
  }
  return plan;
}

