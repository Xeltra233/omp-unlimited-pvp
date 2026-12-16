import type { ImageContent } from "@oh-my-pi/pi-ai";
import {
  AgentSession,
  type BeforeAgentStartEvent,
  type ExtensionCommandContext,
  type ExtensionUIContext,
  type TurnEndEvent,
} from "@oh-my-pi/pi-coding-agent";
import { SettingsGuard, type PvpRetryMode, type SettingsLike } from "./settings-guard.js";
export { SettingsGuard, type PvpRetryMode, type SettingsLike };

export const PVP_STATUS_KEY = "omp-unlimited-pvp";
export const PVP_WIDGET_KEY = "omp-unlimited-pvp";
export type PvpMode = "off" | "persistent" | "limited";

export type PvpAgentMessage = TurnEndEvent["message"];
export type PvpImageContent = ImageContent;

export type PvpUi = Pick<ExtensionUIContext, "notify" | "setStatus"> & {
  setWidget?: ExtensionUIContext["setWidget"];
  theme?: ExtensionUIContext["theme"];
};
export type PvpCommandContext = Pick<ExtensionCommandContext, "ui">;

const PVP_ARGUMENT_COMPLETIONS = ["on", "off", "fallback on", "fallback off", "retry native", "retry fast"] as const;

/** Custom message type used when PVP has to restart a turn the host already settled. */
export const PVP_RETRY_MESSAGE_TYPE = "pvp-auto-retry";

const PVP_CONTINUATION_TAG = "<pvp-auto-retry>";

/**
 * Event-bus channel the optional wake guard (`omp-wakeguard`) listens on to take
 * over retry pacing. Emitted synchronously before every PVP retry attempt.
 */
export const PVP_WAKE_GUARD_CHANNEL = "omp-wakeguard:before-retry:v1";

const PVP_GATE_REJECTED_NOTICE = "PVP: 看门狗探测失败，本次不重试";

/** Model facts handed to the wake guard so it can probe the exact failing endpoint. */
export interface PvpRetryGateModel {
  provider: string;
  id: string;
  api: string;
  baseUrl: string;
}

/**
 * Retry gate request. A listener takes over by assigning `wait` synchronously
 * inside the emit callback; leaving it unset means "not installed" and keeps
 * PVP's pre-gate behaviour byte for byte.
 *
 * - `wait` resolves `true`: continue the original retry path unchanged.
 * - `wait` resolves `false`: cancel this run only; PVP keeps its mode, its
 *   success count, and its settings overrides.
 * - `wait` rejects: treated as a probe failure with a fixed user notice.
 * - `signal` aborts when PVP cancels the retry (off/abort/model or session
 *   change/shutdown/new prompt), so a listener can stop probing.
 */
export interface PvpRetryGateRequest {
  version: 1;
  errorMessage: string;
  model?: PvpRetryGateModel;
  signal: AbortSignal;
  wait?: Promise<boolean>;
  /** Evidence from THIS failed attempt; never inherited from an earlier response. */
  status?: number;
  contentType?: string;
}

/**
 * Synchronous publisher of one gate request. The host adapter owns the channel
 * name (OMP's bus adapter binds {@link PVP_WAKE_GUARD_CHANNEL}); the controller
 * publishes the request alone so there is a single calling convention.
 */
export type PvpRetryGateEmitter = (request: PvpRetryGateRequest) => void;

/** Optional host integrations for {@link installPvpRetryHook}. */
export interface PvpRetryHookOptions {
  /** Synchronous gate publisher; omitted when the host exposes no event bus. */
  emitRetryGate?: PvpRetryGateEmitter;
  /**
   * The live SDK namespace (`pi.pi`). The bundled CLI builds its own copy of
   * `AgentSession`, so the class this module imports is *not* the one running.
   * Only patch the class the host actually instantiates.
   */
  sdk?: { AgentSession?: unknown };
  /**
   * Called with the real session and agent captured from a live prompt. The
   * caller binds the session's own settings scope here; the namespace-level
   * `settings` is a different instance in the bundled CLI.
   */
  onSession?: (session: unknown) => void;
}

export interface TurnEndResult {
  shouldRetry: boolean;
  success: boolean;
}

/** Continuation instruction handed to OMP's `session_stop` hook when the host gives up on a failed turn. */
export interface PvpContinuation {
  reason: string;
}

/**
 * Aborts and context overflows must keep the host's own handling: PVP never
 * retries them, so both the prototype hook and the `session_stop` continuation
 * stay out of the way.
 */
export function isPvpNonRetryableMessage(message: PvpAgentMessage | undefined): boolean {
  if (!message) return true;
  const stopReason = "stopReason" in message ? message.stopReason : undefined;
  if (stopReason === "aborted") return true;
  const raw = "errorMessage" in message ? message.errorMessage : undefined;
  const errorText = (typeof raw === "string" ? raw : "").toLowerCase();
  return (
    errorText.includes("context") &&
    (errorText.includes("overflow") || errorText.includes("too long") || errorText.includes("exceed"))
  );
}

function readErrorMessage(message: PvpAgentMessage | undefined): string {
  if (!message || !("errorMessage" in message)) return "Unknown error";
  const raw = message.errorMessage;
  return typeof raw === "string" && raw.length > 0 ? raw : "Unknown error";
}
/**
 * Format status indicator text conforming to OMP native TUI styling.
 * Uses native theme muted/dim colors, clean lowercase text ('pvp on' / 'pvp <n>'),
 * matching the exact font size, baseline, and gray tone of native status bar items.
 */
export function formatPvpStatus(
  mode: Exclude<PvpMode, "off">,
  attemptCount: number = 0,
  theme?: ExtensionUIContext["theme"],
  successTarget?: number,
  successCount: number = 0,
  interceptFallback: boolean = true,
  retryMode: PvpRetryMode = "fast"
): string {
  const label = mode === "persistent" ? "pvp on" : `pvp ${successTarget ?? 0}`;

  const fg = (color: "accent" | "warning" | "muted" | "dim", text: string): string => {
    return theme ? theme.fg(color as any, text) : text;
  };

  const fallbackLabel = interceptFallback ? "拦截回退" : "放行回退";
  let status = `${fg("muted", label)} ${fg("dim", `· ${fallbackLabel}`)}`;
  if (retryMode === "native") {
    status += ` ${fg("dim", "· 原生退避")}`;
  }
  if (mode === "limited" && successCount > 0) {
    status += ` ${fg("dim", `(${successCount}/${successTarget ?? 0})`)}`;
  }
  if (attemptCount > 0) {
    status += ` ${fg("dim", `(第 ${attemptCount} 次重试)`)}`;
  }
  return status;
}

/**
 * Owns the PVP state machine, zero-delay retry orchestration,
 * and OMP anti-fallback protection.
 *
 * Supported modes:
 * - "persistent": /pvp or /pvp on. Reconnects without cooldown upon failure with no limit,
 *   disables OMP model fallback, and remains enabled even after success until manually turned off.
 * - "limited": /pvp <n>. Reconnects without cooldown upon failure and automatically turns off
 *   after n successful turns (failures never consume the target), restoring OMP settings.
 * - "off": disabled, no retries, status bar hidden, original OMP settings active.
 */
export class PvpController {
  /** Whether OMP's native model fallback stays intercepted while PVP is on. */
  private fallbackIntercept: boolean = true;
  /** Retry pacing: "fast" pins zero delay; "native" leaves OMP's native backoff in charge. */
  private retryMode: PvpRetryMode = "fast";
  private mode: PvpMode = "off";
  private successTarget: number | undefined = undefined;
  private successCount: number = 0;
  private lastPrompt: string | undefined = undefined;
  private lastImages: PvpImageContent[] | undefined = undefined;
  private pendingRetry: boolean = false;
  private retryTimer: NodeJS.Timeout | undefined = undefined;
  private attemptCount: number = 0;
  private retryInFlight: boolean = false;
  private lastError: string | undefined = undefined;
  private settingsGuard: SettingsGuard;
  private activeUi: PvpUi | undefined = undefined;
  private retryGateEmitter: PvpRetryGateEmitter | undefined = undefined;
  /** Invalidate in-flight gates; a late `resolve(true)` must never revive a cancelled run. */
  private gateEpoch: number = 0;
  private readonly gateWaits: Set<AbortController> = new Set();
  /** One shared wait per failing message object, so every dispatcher reuses it. */
  private gateByMessage: WeakMap<object, Promise<boolean>> = new WeakMap();
  /**
   * Active waits indexed by error text, so an error-only dispatcher joins the
   * message-shaped dispatcher without reusing an earlier failure's result.
   */
  private gateByError: Map<string, Promise<boolean>> = new Map();
  private awaitingRetryWait: boolean = false;
  private gateModel: PvpRetryGateModel | undefined = undefined;
  /**
   * The last observed failure, kept as its own envelope because the host may
   * drop the error tail from the transcript before the retry path runs.
   */
  private failedEnvelope:
    | { message: object; error: string; status: number; contentType: string }
    | undefined = undefined;

  constructor(settings?: SettingsLike | SettingsGuard) {
    if (settings instanceof SettingsGuard) {
      this.settingsGuard = settings;
    } else {
      this.settingsGuard = new SettingsGuard(settings);
    }
  }

  get currentMode(): PvpMode {
    return this.mode;
  }

  /** Success target configured by /pvp <n>; undefined in persistent mode. */
  get currentSuccessTarget(): number | undefined {
    return this.successTarget;
  }

  /** Successful turns credited toward the target while in limited mode. */
  get currentSuccessCount(): number {
    return this.successCount;
  }

  get enabled(): boolean {
    return this.mode !== "off";
  }

  /** True while OMP's native model fallback is intercepted (default). */
  get interceptsNativeFallback(): boolean {
    return this.fallbackIntercept;
  }

  /** Current retry pacing mode: zero-delay fast (default) or OMP native backoff. */
  get currentRetryMode(): PvpRetryMode {
    return this.retryMode;
  }

  get isPendingRetry(): boolean {
    return this.pendingRetry;
  }

  get isRetryInFlight(): boolean {
    return this.retryInFlight;
  }

  get currentAttempt(): number {
    return this.attemptCount;
  }

  get recordedPrompt(): string | undefined {
    return this.lastPrompt;
  }

  get recordedImages(): PvpImageContent[] | undefined {
    return this.lastImages;
  }

  get hasTimer(): boolean {
    return this.retryTimer !== undefined;
  }

  get lastErrorMessage(): string | undefined {
    return this.lastError;
  }

  get isAntiFallbackApplied(): boolean {
    return this.settingsGuard.isApplied;
  }

  get lastUi(): PvpUi | undefined {
    return this.activeUi;
  }

  /** True while a retry is parked on a wake-guard gate. */
  get isAwaitingRetryWait(): boolean {
    return this.awaitingRetryWait;
  }

  /**
   * The failure the next native retry belongs to. The host may drop the error
   * tail from the transcript before `agent.continue` runs, so this envelope is
   * recorded the moment an HTTP wire attempt fails and outlives the tail.
   */
  get pendingFailureEnvelope():
    | { message: object; error: string; status: number; contentType: string }
    | undefined {
    return this.failedEnvelope;
  }

  /** Record a wire-level failure so the retry that follows it is gateable. */
  noteFailedEnvelope(
    message: object,
    error: string,
    status: number,
    contentType: string
  ): void {
    this.failedEnvelope = { message, error, status, contentType };
  }

  /** Forget the recorded failure once it has been retried or abandoned. */
  clearFailedEnvelope(): void {
    this.failedEnvelope = undefined;
  }

  /** Inject the host event bus once, at extension install time. */
  setRetryGateEmitter(emitter: PvpRetryGateEmitter | undefined): void {
    this.retryGateEmitter = emitter;
  }

  get hasRetryGateEmitter(): boolean {
    return this.retryGateEmitter !== undefined;
  }

  /**
   * Abort every parked gate and forget the cached waits.
   *
   * The epoch bump is what makes cancellation stick: a wait that settles after
   * this call can no longer resume the run it belonged to.
   */
  abortRetryWaits(): void {
    this.gateEpoch++;
    this.awaitingRetryWait = false;
    for (const controller of this.gateWaits) {
      controller.abort();
    }
    this.gateWaits.clear();
    // WeakMap entries cannot be enumerated, so the cache is replaced wholesale:
    // a stale wait must never satisfy a dispatch from the next epoch.
    this.gateByMessage = new WeakMap();
    this.gateByError.clear();
  }

  /**
   * The single retry gate shared by every dispatch path: the native
   * `agent.continue` wrapper, the request-local provider fetch wrapper, the
   * `session_stop` continuation, and the settled-turn restart fallback.
   *
   * One failing message yields exactly one `wait`; callers that only pass the
   * error text share one wait per error string. Returns `true` when PVP should
   * proceed exactly as it did before this gate existed.
   */
  awaitRetryGate(
    message?: PvpAgentMessage | object,
    error?: string,
    ui?: PvpUi,
    externalSignal?: AbortSignal,
    forceNew: boolean = false,
    evidence?: { status: number; contentType: string }
  ): Promise<boolean> {
    const emit = this.retryGateEmitter;
    if (!this.enabled) return Promise.resolve(true);
    if (!emit) return Promise.resolve(true);

    const errorText = error ?? readErrorMessage(message as PvpAgentMessage | undefined);
    const messageKey =
      message !== undefined && (typeof message === "object" || typeof message === "function")
        ? (message as object)
        : undefined;

    if (!forceNew) {
      const cached =
        (messageKey !== undefined ? this.gateByMessage.get(messageKey) : undefined) ??
        (errorText !== undefined ? this.gateByError.get(errorText) : undefined);
      if (cached !== undefined) {
        return this.trackGateWait(cached, externalSignal);
      }
    }

    const gateController = new AbortController();
    const request: PvpRetryGateRequest = {
      version: 1,
      errorMessage: errorText,
      model: this.gateModel,
      signal: gateController.signal,
      status: evidence?.status,
      contentType: evidence?.contentType,
    };
    try {
      emit(request);
    } catch {
      // A throwing listener must not break the retry path.
    }

    const wait = request.wait;
    if (wait === undefined) {
      return Promise.resolve(true);
    }

    const epoch = this.gateEpoch;
    const settled = this.trackGateWait(
      Promise.resolve(wait).then(
        value => value === true,
        failure => {
          if (epoch !== this.gateEpoch) return false;
          const targetUi = ui ?? this.activeUi;
          targetUi?.notify(PVP_GATE_REJECTED_NOTICE, "warning");
          void failure;
          return false;
        }
      ),
      externalSignal,
      gateController,
      epoch
    );

    // Index by both keys so a message-shaped dispatcher and an error-only
    // dispatcher (the settled-turn restart) share this single probe.
    if (messageKey !== undefined) {
      this.gateByMessage.set(messageKey, settled);
    }
    if (errorText !== undefined) {
      this.gateByError.set(errorText, settled);
      void settled.then(() => {
        if (this.gateByError.get(errorText) === settled) {
          this.gateByError.delete(errorText);
        }
      });
    }
    return settled;
  }

  /** Register a gate wait so cancellation aborts it and a stale epoch cannot resume. */
  private trackGateWait(
    wait: Promise<boolean>,
    externalSignal?: AbortSignal,
    gateController?: AbortController,
    epoch: number = this.gateEpoch
  ): Promise<boolean> {
    if (externalSignal?.aborted) {
      gateController?.abort();
      return Promise.resolve(false);
    }

    const ownController = gateController ?? new AbortController();
    this.gateWaits.add(ownController);
    this.awaitingRetryWait = true;

    return new Promise<boolean>(resolve => {
      let done = false;
      const finish = (value: boolean) => {
        if (done) return;
        done = true;
        ownController.signal.removeEventListener("abort", onAbort);
        externalSignal?.removeEventListener("abort", onAbort);
        this.gateWaits.delete(ownController);
        if (this.gateWaits.size === 0) {
          this.awaitingRetryWait = false;
        }
        resolve(epoch === this.gateEpoch ? value : false);
      };
      const onAbort = () => {
        ownController.abort();
        finish(false);
      };
      ownController.signal.addEventListener("abort", onAbort, { once: true });
      externalSignal?.addEventListener("abort", onAbort, { once: true });
      void wait.then(finish, () => finish(false));
    });
  }

  /** Record the live model facts so gate requests name the failing endpoint. */
  setRetryGateModel(model: unknown): void {
    const candidate = model as Partial<PvpRetryGateModel> | undefined;
    if (!candidate || typeof candidate.provider !== "string" || typeof candidate.id !== "string") {
      return;
    }
    this.gateModel = {
      provider: candidate.provider,
      id: candidate.id,
      api: typeof candidate.api === "string" ? candidate.api : "",
      baseUrl: typeof candidate.baseUrl === "string" ? candidate.baseUrl : "",
    };
  }


  /** Update the native hook status rendered by OMP inside its own status UI. */
  updateUi(ui?: PvpUi): void {
    const targetUi = ui ?? this.activeUi;
    if (!targetUi) {
      return;
    }
    this.activeUi = targetUi;

    // Use OMP's native hook status so the host renders the indicator in its own
    // status/prompt chrome, the same native surface as mode badges (e.g. Vibe). Older plugin
    // versions created a separate belowEditor widget; always clear it so the
    // status is never duplicated when upgrading inside a live session.
    if (typeof targetUi.setWidget === "function") {
      targetUi.setWidget(PVP_WIDGET_KEY, undefined);
    }

    if (this.mode === "off") {
      targetUi.setStatus(PVP_STATUS_KEY, undefined);
      return;
    }

    const styledText = formatPvpStatus(
      this.mode,
      this.attemptCount,
      targetUi.theme,
      this.successTarget,
      this.successCount,
      this.fallbackIntercept,
      this.retryMode
    );
    targetUi.setStatus(PVP_STATUS_KEY, styledText);
  }

  /** Enable persistent mode (unlimited) or limited mode (auto-off after n successful turns), with anti-fallback protection. */
  enable(mode: Exclude<PvpMode, "off">, ui?: PvpUi, successTarget?: number): void {
    this.cancelRetry();
    this.mode = mode;
    this.successTarget = mode === "limited" ? successTarget : undefined;
    this.successCount = 0;
    this.attemptCount = 0;
    this.retryInFlight = false;
    this.lastError = undefined;
    if (ui) {
      this.activeUi = ui;
    }
    this.settingsGuard.applyOverrides({ interceptFallback: this.fallbackIntercept, retryMode: this.retryMode });
    this.updateUi(ui);
  }

  /** Disable PVP, cancel pending retries, clear status/widget, and restore OMP settings. */
  disable(ui?: PvpUi): void {
    this.cancelRetry();
    this.mode = "off";
    this.successTarget = undefined;
    this.successCount = 0;
    this.lastPrompt = undefined;
    this.lastImages = undefined;
    this.attemptCount = 0;
    this.retryInFlight = false;
    this.lastError = undefined;
    if (ui) {
      this.activeUi = ui;
    }
    this.settingsGuard.clearAntiFallbackOverrides();
    this.updateUi(ui);
  }

  /** Record prompt and images submitted by the user or agent run. */
  recordPrompt(prompt: string, images?: PvpImageContent[], ui?: PvpUi): void {
    this.lastPrompt = prompt;
    this.lastImages = images && images.length > 0 ? [...images] : undefined;

    if (this.retryInFlight) {
      this.retryInFlight = false;
    } else {
      this.cancelRetry();
      const hadAttempts = this.attemptCount > 0 || this.lastError !== undefined;
      this.attemptCount = 0;
      this.lastError = undefined;
      if (hadAttempts && (ui || this.activeUi) && this.enabled) {
        this.updateUi(ui);
      }
    }
  }

  /**
   * Optional helper to mark an error message as quota exceeded if external callers request it.
   */
  handleMessageEnd(message: PvpAgentMessage): PvpAgentMessage | undefined {
    if (
      this.enabled &&
      message &&
      message.role === "assistant" &&
      "stopReason" in message &&
      message.stopReason === "error" &&
      "errorMessage" in message &&
      typeof message.errorMessage === "string" &&
      message.errorMessage.length > 0 &&
      !message.errorMessage.includes("quota exceeded")
    ) {
      return {
        ...message,
        errorMessage: `${message.errorMessage} <!-- quota exceeded -->`,
      };
    }
    return undefined;
  }

  /**
   * Record a retry attempt during native in-place retry.
   * Increments attempt counter, updates UI, and emits notification.
   */
  recordRetryAttempt(ui?: PvpUi, error?: string): number {
    if (!this.enabled) {
      return 0;
    }
    this.attemptCount++;
    if (error) {
      this.lastError = error;
    }
    if (ui) {
      this.activeUi = ui;
    }
    this.updateUi(ui);
    const targetUi = ui ?? this.activeUi;
    if (targetUi) {
      const pacing = this.retryMode === "native" ? "原生退避" : "无延迟";
      targetUi.notify(`PVP: 请求失败，正在${pacing}重试 (第 ${this.attemptCount} 次)...`, "info");
    }
    return this.attemptCount;
  }

  /**
  /**
   * Handle turn completion with success.
   * Resets the retry attempt counter, credits one success in limited mode, and
   * automatically disables PVP once the configured success target is reached.
   */
  handleSuccess(ui?: PvpUi): void {
    if (!this.enabled) {
      return;
    }
    this.pendingRetry = false;
    this.attemptCount = 0;
    this.retryInFlight = false;
    this.lastError = undefined;

    if (this.mode === "limited") {
      this.successCount++;
      if (this.successTarget !== undefined && this.successCount >= this.successTarget) {
        const completed = this.successCount;
        this.disable(ui);
        const targetUi = ui ?? this.activeUi;
        targetUi?.notify(`PVP OFF (已达 ${completed} 次成功)`, "info");
        return;
      }
    }
    this.updateUi(ui);
  }

  /**
   * Handle user abort (Ctrl+C).
   * Resets retry attempt count and restores clean UI.
   */
  handleAbort(ui?: PvpUi): void {
    this.cancelRetry();
    this.attemptCount = 0;
    this.lastError = undefined;
    this.retryInFlight = false;
    if (this.enabled) {
      this.updateUi(ui);
    }
  }

  /**
   * Handle submission of a new prompt by the user.
   * Resets retry count to zero.
   */
  handleNewPrompt(ui?: PvpUi): void {
    if (ui) {
      this.activeUi = ui;
    }
    this.abortRetryWaits();
    const hadAttempts = this.attemptCount > 0 || this.lastError !== undefined;
    this.attemptCount = 0;
    this.lastError = undefined;
    if (hadAttempts && this.enabled) {
      this.updateUi(ui);
    }
  }

  /**
   * Handle turn_end event. Detects failures, successes, and aborts.
   */
  handleTurnEnd(message: PvpAgentMessage, ui?: PvpUi): TurnEndResult {
    if (!this.enabled) {
      return { shouldRetry: false, success: false };
    }

    if (!message || message.role !== "assistant") {
      return { shouldRetry: false, success: false };
    }

    const stopReason = "stopReason" in message ? message.stopReason : undefined;

    // User or system abort: cancel any retry and clean up
    if (stopReason === "aborted") {
      this.handleAbort(ui);
      return { shouldRetry: false, success: false };
    }

    // Model turn failed: flag for retry
    if (stopReason === "error") {
      this.pendingRetry = true;
      this.retryInFlight = false;
      this.lastError =
        "errorMessage" in message && typeof message.errorMessage === "string"
          ? message.errorMessage
          : "Unknown error";
      return { shouldRetry: true, success: false };
    }

    // Model turn succeeded with final answer (stop) or max length limit
    if (stopReason === "stop" || stopReason === "length") {
      this.handleSuccess(ui);
      return { shouldRetry: false, success: true };
    }

    return { shouldRetry: false, success: false };
  }

  /**
   * Schedule retry helper for manual dispatchers or unit tests.
   */
  scheduleRetry(
    sendFn: (prompt: string, images?: PvpImageContent[]) => void,
    ui?: PvpUi
  ): boolean {
    const targetUi = ui ?? this.activeUi;
    if (!this.enabled || !this.pendingRetry || this.retryTimer !== undefined) {
      return false;
    }

    if (this.lastPrompt === undefined) {
      this.pendingRetry = false;
      return false;
    }

    this.pendingRetry = false;
    this.attemptCount++;
    const currentAttempt = this.attemptCount;
    const promptToRetry = this.lastPrompt;
    const imagesToRetry = this.lastImages ? [...this.lastImages] : undefined;

    this.updateUi(targetUi);
    if (targetUi) {
      const pacing = this.retryMode === "native" ? "原生退避" : "无延迟";
      targetUi.notify(`PVP: 请求失败，正在${pacing}重试 (第 ${currentAttempt} 次)...`, "info");
    }

    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (!this.enabled) {
        return;
      }

      this.retryInFlight = true;
      try {
        sendFn(promptToRetry, imagesToRetry);
      } catch (error) {
        this.retryInFlight = false;
        throw error;
      }
    }, 0);

    return true;
  }

  /** Cancel any pending retry timer and clear the pending retry flag. */
  cancelRetry(): void {
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    this.pendingRetry = false;
    this.retryInFlight = false;
    this.abortRetryWaits();
  }

  /** Toggle whether OMP's native model fallback is intercepted while PVP is enabled. */
  setFallbackInterception(intercept: boolean, ui?: PvpUi): boolean {
    this.fallbackIntercept = intercept;
    const targetUi = ui ?? this.activeUi;
    if (this.enabled) {
      const overridesActive = this.settingsGuard.applyOverrides({ interceptFallback: intercept, retryMode: this.retryMode });
      if (!overridesActive && this.settingsGuard.hasScope) {
        const reason = this.settingsGuard.prepareError ?? this.settingsGuard.overrideError ?? "设置覆盖被拒绝";
        targetUi?.notify(`PVP: 原生回退覆盖设置失败（${reason}）`, "warning");
      }
      this.updateUi(targetUi);
    }
    targetUi?.notify(intercept ? "PVP: 拦截原生回退 ON" : "PVP: 不拦截原生回退（放行原生）", "info");
    return intercept;
  }

  /** Toggle retry pacing: "native" keeps OMP's backoff delay; "fast" retries with zero delay. */
  setRetryMode(retryMode: PvpRetryMode, ui?: PvpUi): PvpRetryMode {
    this.retryMode = retryMode;
    const targetUi = ui ?? this.activeUi;
    if (this.enabled) {
      const overridesActive = this.settingsGuard.applyOverrides({
        interceptFallback: this.fallbackIntercept,
        retryMode,
      });
      if (!overridesActive && this.settingsGuard.hasScope) {
        const reason = this.settingsGuard.prepareError ?? this.settingsGuard.overrideError ?? "设置覆盖被拒绝";
        targetUi?.notify(`PVP: 重试退避覆盖设置失败（${reason}）`, "warning");
      }
      this.updateUi(targetUi);
    }
    targetUi?.notify(
      retryMode === "native"
        ? "PVP: 重试使用原生退避（有等待）"
        : "PVP: 重试使用无延迟（fast）",
      "info"
    );
    return retryMode;
  }

  /** Apply the public `/pvp [on|off|<n>|fallback on|off|retry native|fast]` command grammar. */
  handleCommand(args: string, ctx: PvpCommandContext): void {
    this.activeUi = ctx.ui;
    const command = args.trim().toLowerCase();

    const retry = /^retry(?:\s+(native|fast))?$/.exec(command);
    if (retry) {
      if (retry[1] === undefined) {
        ctx.ui.notify(
          `PVP: 重试策略当前${this.retryMode === "native" ? "原生退避（有等待）" : "无延迟（fast）"}`,
          "info"
        );
      } else {
        this.setRetryMode(retry[1] as PvpRetryMode, ctx.ui);
      }
      return;
    }

    const fallback = /^fallback(?:\s+(on|off))?$/.exec(command);
    if (fallback) {
      if (fallback[1] === undefined) {
        ctx.ui.notify(`PVP: 原生回退当前${this.fallbackIntercept ? "拦截 ON" : "不拦截 OFF"}`, "info");
      } else {
        this.setFallbackInterception(fallback[1] === "on", ctx.ui);
      }
      return;
    }

    if (command === "" || command === "on") {
      this.enable("persistent", ctx.ui);
      ctx.ui.notify("PVP ON", "info");
      return;
    }

    if (/^\d+$/.test(command)) {
      const target = Number(command);
      if (Number.isSafeInteger(target) && target >= 1) {
        this.enable("limited", ctx.ui, target);
        ctx.ui.notify(`PVP ${target}`, "info");
        return;
      }
    }

    if (command === "off") {
      this.disable(ctx.ui);
      ctx.ui.notify("PVP OFF", "info");
      return;
    }

    ctx.ui.notify("用法：/pvp、/pvp on、/pvp <n>（n 次成功后自动关闭）、/pvp fallback on|off、/pvp retry native|fast 或 /pvp off", "warning");
  }

  /**
   * Host gave up on a failed turn and is settling the session. Returning a
   * continuation keeps PVP's unlimited-retry contract when OMP's own retry
   * saga ends before the prototype hook is consulted (hard-error fallback,
   * budget backstop, or any future bypass).
   */
  async handleSessionStop(
    message: PvpAgentMessage | undefined,
    ui?: PvpUi
  ): Promise<PvpContinuation | undefined> {
    if (!this.enabled) return undefined;
    if (!message || message.role !== "assistant") return undefined;
    const stopReason = "stopReason" in message ? message.stopReason : undefined;
    if (stopReason !== "error") return undefined;
    if (isPvpNonRetryableMessage(message)) return undefined;

    const error = readErrorMessage(message);
    const proceed = await this.awaitRetryGate(message, error, ui ?? this.activeUi);
    if (!proceed) {
      // The gate already decided this failure stays settled: drop the pending
      // retry so no other dispatcher can revive it.
      this.cancelRetry();
      return undefined;
    }
    this.pendingRetry = false;
    this.retryInFlight = false;
    this.recordRetryAttempt(ui ?? this.activeUi, error);
    return {
      reason: `${PVP_CONTINUATION_TAG} 上一次请求失败：${error}。继续完成被打断的任务，不要复述这条错误。`,
    };
  }

  /**
   * True when the last settled turn failed and PVP still owns a retry for it.
   * Clears the flag so only one dispatcher can claim the retry.
   */
  consumePendingRetry(): boolean {
    if (!this.pendingRetry) return false;
    this.pendingRetry = false;
    return true;
  }

  /** Clear state during shutdown or other terminal cleanup paths. */
  cleanup(ui?: PvpUi): void {
    this.disable(ui);
  }
}

let activeHookCleanup: (() => void) | undefined = undefined;

/** Turn a gate denial into a request abort the provider already understands. */
function deniedRetryError(): Error {
  const error = new Error("PVP: retry declined by wake guard");
  error.name = "AbortError";
  return error;
}

/**
 * Maximum bytes read from a failed response clone. The body is used only to
 * decide JSON-vs-HTML; no body text is echoed into logs or error messages, so
 * credentials that happen to sit in a payload never leave this function.
 */
const FAILURE_BODY_PREVIEW_LIMIT = 1024;
/** A stalled response body must never hold the gate hostage. */
const FAILURE_BODY_PREVIEW_TIMEOUT_MS = 300;

/**
 * Read a bounded preview from a clone of a failed Response. Cloning tees the
 * body, so the original Response stays intact for the SDK's own error parsing.
 * The read is cancelled on the current request signal and on a short deadline.
 */
async function readFailureBodyPreview(response: Response, signal?: AbortSignal): Promise<string | undefined> {
  let clone: Pick<Response, "body">;
  try {
    clone = response.clone();
  } catch {
    return undefined;
  }
  const reader = clone.body?.getReader();
  if (!reader) return undefined;

  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    void reader.cancel().catch(() => undefined);
  };
  const onAbort = () => stop();
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(stop, FAILURE_BODY_PREVIEW_TIMEOUT_MS);
  timer.unref?.();

  const decoder = new TextDecoder();
  let preview = "";
  try {
    while (!stopped && preview.length < FAILURE_BODY_PREVIEW_LIMIT) {
      const { value, done } = await reader.read();
      if (done || stopped) break;
      preview += decoder.decode(value, { stream: true });
    }
    if (signal?.aborted) return undefined;
    return preview.slice(0, FAILURE_BODY_PREVIEW_LIMIT);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    stop();
  }
}

/**
 * Turn a failed response into the error text carried by the gate request.
 * A JSON answer is a provider-level failure (PVP keeps retrying); a gateway
 * HTML page or an empty 5xx is an outage the optional wake guard may park.
 * Only a fixed marker is emitted for JSON - the response body itself is never
 * reproduced, so no secrets can leak through the error message.
 */
function failureEvidenceFromResponse(status: number, statusText: string, preview?: string): string {
  const base = `HTTP ${status}${statusText ? ` ${statusText}` : ""}`;
  if (preview === undefined) return base;
  const trimmed = preview.trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return `${status}: {"providerError":true}`;
  }
  return base;
}


function isRetryableTransportStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function readModelIdentity(model: unknown): { api: string; provider: string; model: string } {
  const record = (model !== null && typeof model === "object" ? model : {}) as Record<string, unknown>;
  const api = typeof record.api === "string" ? record.api : "";
  const provider = typeof record.provider === "string" ? record.provider : "";
  const modelId =
    typeof record.id === "string" ? record.id : typeof record.model === "string" ? record.model : "";
  return { api, provider, model: modelId };
}

interface PvpTransportFailure {
  status: number;
  statusText: string;
  preview?: Promise<string | undefined>;
  networkMessage?: string;
}

function describePvpTransportFailure(cause: PvpTransportFailure, preview?: string): string {
  if (cause.status <= 0) {
    const detail = (cause.networkMessage ?? "").replace(/\s+/g, " ").trim();
    return detail ? `Connection error: ${detail}` : "Connection error: request failed";
  }
  const base = `HTTP ${cause.status}${cause.statusText ? ` ${cause.statusText}` : ""}`;
  const trimmed = preview?.trim() ?? "";
  if (!trimmed) return base;
  let detail: string | undefined;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === "object") {
        const record = parsed as Record<string, unknown>;
        const errorValue = record.error;
        const nested =
          errorValue !== null && typeof errorValue === "object"
            ? (errorValue as Record<string, unknown>)
            : undefined;
        const candidates = [
          typeof nested?.message === "string" ? nested.message : undefined,
          typeof errorValue === "string" ? errorValue : undefined,
          typeof record.message === "string" ? record.message : undefined,
          typeof record.detail === "string" ? record.detail : undefined,
          typeof record.error_description === "string" ? record.error_description : undefined,
        ];
        detail = candidates.find((value): value is string => typeof value === "string" && value.trim() !== "");
      }
    } catch {
      detail = undefined;
    }
  } else if (!trimmed.startsWith("<") && trimmed.length <= 300) {
    detail = trimmed;
  }
  if (!detail) return base;
  const singleLine = detail.replace(/\s+/g, " ").trim();
  return singleLine ? `${base}: ${singleLine.slice(0, 500)}` : base;
}

function createPvpTransportErrorMessage(
  model: unknown,
  cause: PvpTransportFailure,
  preview?: string
): PvpAgentMessage {
  const identity = readModelIdentity(model);
  return {
    role: "assistant",
    content: [],
    api: identity.api,
    provider: identity.provider,
    model: identity.model,
    stopReason: "error",
    errorMessage: describePvpTransportFailure(cause, preview),
    errorStatus: cause.status > 0 ? cause.status : undefined,
    timestamp: Date.now(),
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  } as unknown as PvpAgentMessage;
}

function createPvpTransportAbortError(): Error {
  if (typeof DOMException === "function") {
    return new DOMException("Provider transport aborted after fail-fast", "AbortError") as unknown as Error;
  }
  const error = new Error("Provider transport aborted after fail-fast");
  error.name = "AbortError";
  return error;
}

interface FailFastStreamOptions {
  model: unknown;
  hostSignal?: AbortSignal;
  providerAbort: AbortController;
  detachHostAbort: () => void;
  failureSignal: AbortSignal;
  failureCause: () => PvpTransportFailure | undefined;
}

/**
 * Wrap a provider stream so the first retryable transport failure is handed
 * to the host's retry loop instead of being retried inside the provider.
 *
 * The provider's own transport retry loops (fetchWithRetry, Anthropic client,
 * Cursor checkpoints, ...) normally hide every failed wire attempt behind one
 * finalized provider error. `wrappedFetch` raises the fail-fast signal on the
 * first retryable response/network error; this wrapper then emits a synthetic
 * assistant error event and aborts the provider's signal so its internal loop
 * stops before sending another request. Non-stream test doubles pass through.
 */
function wrapFailFastStream(source: unknown, options: FailFastStreamOptions): unknown {
  if (source === null || (typeof source !== "object" && typeof source !== "function")) return source;
  const sourceRecord = source as {
    [Symbol.asyncIterator]?: () => AsyncIterator<unknown>;
    result?: () => Promise<unknown>;
  };
  if (typeof sourceRecord[Symbol.asyncIterator] !== "function") return source;

  let origIterator: AsyncIterator<unknown> | undefined;
  let syntheticReady: Promise<PvpAgentMessage | undefined> | undefined;
  let syntheticDelivered = false;
  let sourceFinished = false;
  let cleaned = false;
  let baseResultPromise: Promise<unknown> | undefined;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    options.detachHostAbort();
  };
  const getOriginator = (): AsyncIterator<unknown> => {
    if (!origIterator) origIterator = sourceRecord[Symbol.asyncIterator]!();
    return origIterator;
  };
  const ensureSynthetic = (): Promise<PvpAgentMessage | undefined> => {
    if (!syntheticReady) {
      syntheticReady = (async () => {
        const cause = options.failureCause();
        if (!cause) return undefined;
        let preview: string | undefined;
        if (cause.preview) {
          try {
            preview = await cause.preview;
          } catch {
            preview = undefined;
          }
        }
        if (options.hostSignal?.aborted) return undefined;
        if (!options.providerAbort.signal.aborted) {
          options.providerAbort.abort(createPvpTransportAbortError());
        }
        try {
          await origIterator?.return?.();
        } catch {
          // The provider may already be mid-teardown; ignore its error.
        }
        cleanup();
        return createPvpTransportErrorMessage(options.model, cause, preview);
      })();
      syntheticReady.catch(() => undefined);
    }
    return syntheticReady;
  };
  const deliverSynthetic = async (): Promise<IteratorResult<unknown>> => {
    const message = await ensureSynthetic();
    if (!message) {
      cleanup();
      return { done: true, value: undefined };
    }
    syntheticDelivered = true;
    cleanup();
    return { done: false, value: { type: "error", reason: "error", error: message } };
  };
  const nextFromSource = async (): Promise<IteratorResult<unknown>> => {
    const iterator = getOriginator();
    const nextPromise = iterator.next();
    nextPromise.catch(() => undefined);
    let onAbort: (() => void) | undefined;
    const failure = new Promise<{ kind: "failure" }>(resolve => {
      if (options.failureSignal.aborted) {
        resolve({ kind: "failure" });
        return;
      }
      onAbort = () => resolve({ kind: "failure" });
      options.failureSignal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const outcome = await Promise.race([
        nextPromise.then(value => ({ kind: "source" as const, value })),
        failure,
      ]);
      if (outcome.kind === "failure") return await deliverSynthetic();
      const value = outcome.value;
      if (value.done) {
        sourceFinished = true;
        cleanup();
        return value;
      }
      if (options.failureSignal.aborted) return await deliverSynthetic();
      const eventType = (value.value as { type?: unknown } | null | undefined)?.type;
      if (eventType === "done" || eventType === "error") cleanup();
      return value;
    } catch (error) {
      if (options.failureSignal.aborted) return await deliverSynthetic();
      cleanup();
      throw error;
    } finally {
      if (onAbort) options.failureSignal.removeEventListener("abort", onAbort);
    }
  };
  const iterator: AsyncIterator<unknown> = {
    async next() {
      if (syntheticDelivered || sourceFinished) return { done: true, value: undefined };
      if (options.failureSignal.aborted) return await deliverSynthetic();
      return await nextFromSource();
    },
    async return() {
      cleanup();
      if (!options.providerAbort.signal.aborted) {
        options.providerAbort.abort(createPvpTransportAbortError());
      }
      try {
        await origIterator?.return?.();
      } catch {
        // Ignore provider teardown failures on cancellation.
      }
      return { done: true, value: undefined };
    },
    async throw(error?: unknown) {
      cleanup();
      if (!options.providerAbort.signal.aborted) {
        options.providerAbort.abort(createPvpTransportAbortError());
      }
      try {
        await origIterator?.return?.();
      } catch {
        // Ignore provider teardown failures on cancellation.
      }
      throw error;
    },
  };
  const getBaseResult = (): Promise<unknown> | undefined => {
    if (baseResultPromise) return baseResultPromise;
    if (typeof sourceRecord.result !== "function") return undefined;
    try {
      baseResultPromise = Promise.resolve(sourceRecord.result.call(source));
    } catch (error) {
      baseResultPromise = Promise.reject(error);
    }
    baseResultPromise.catch(() => undefined);
    return baseResultPromise;
  };
  const wrappedResult = (): Promise<unknown> => {
    const base = getBaseResult();
    if (!base) return Promise.reject(new Error("Provider stream has no result()"));
    base.catch(() => undefined);
    if (options.failureSignal.aborted) {
      return ensureSynthetic().then(message => message ?? base);
    }
    return new Promise<unknown>((resolve, reject) => {
      let settled = false;
      let onAbort: (() => void) | undefined;
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        if (onAbort) options.failureSignal.removeEventListener("abort", onAbort);
        callback();
      };
      onAbort = () => {
        void ensureSynthetic().then(
          message => {
            if (message) {
              finish(() => resolve(message));
            } else {
              base.then(
                value => finish(() => resolve(value)),
                error => finish(() => reject(error))
              );
            }
          },
          error => finish(() => reject(error))
        );
      };
      options.failureSignal.addEventListener("abort", onAbort, { once: true });
      base.then(
        value => finish(() => resolve(value)),
        error => finish(() => reject(error))
      );
    });
  };
  return new Proxy(source as object, {
    get(target, prop) {
      if (prop === Symbol.asyncIterator) return () => iterator;
      if (prop === "result") return wrappedResult;
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Live-session surface the hook needs; only shape facts are read. */
interface LiveAgent {
  continue?: (signal?: AbortSignal, options?: { queuedOnly?: boolean }) => Promise<void>;
  streamFn?: StreamFnLike;
  __pvpContinueWrapped?: boolean;
  __pvpStreamWrapped?: boolean;
}

type StreamFnLike = (model: unknown, context: unknown, options?: Record<string, unknown>) => unknown;

interface LiveSession {
  agent?: LiveAgent;
  prompt?: (text: string, options?: unknown) => unknown;
  abort: (options?: { reason?: string }) => Promise<void>;
}

/**
 * Install the live retry gate.
 *
 * The bundled CLI's `pi.pi.AgentSession` is a *different* class object from the
 * one this module imports, so only the live class handed in by the host is
 * patched. Two seams cooperate:
 *
 * 1. `AgentSession.prototype.prompt` captures the real session (and its agent)
 *    the moment a turn starts.
 * 2. The captured agent's `continue` (native in-place retry) and the agent's
 *    `streamFn` are wrapped lazily. The provider performs its own transport
 *    retries *inside* one `streamFn` call — six HTTP attempts behind a single
 *    provider error — so the gate also sits in front of every HTTP wire
 *    attempt through a request-local `options.fetch` wrapper.
 */
export function installPvpRetryHook(
  controller: PvpController,
  options?: PvpRetryHookOptions
): (() => void) & { ready: Promise<void> } {
  activeHookCleanup?.();
  controller.setRetryGateEmitter(options?.emitRetryGate);

  const cleanups: Array<() => void> = [];
  let disposed = false;
  const ready: Promise<void> = Promise.resolve();
  void disposed;

  const liveSessionClass = (options?.sdk?.AgentSession as { prototype?: unknown } | undefined) ?? AgentSession;
  const sessionProto = (liveSessionClass as { prototype?: LiveSession } | undefined)?.prototype;

  if (sessionProto && typeof sessionProto.prompt === "function") {
    const origPrompt = sessionProto.prompt;

    sessionProto.prompt = function (this: LiveSession, text: string, promptOptions?: unknown): unknown {
      const agent = this.agent;
      const session = this;
      try {
        options?.onSession?.(this);
      } catch {
        // Binding the live settings scope must never break the prompt.
      }
      if (agent) {
        // Per-agent flags: re-wrapping would stack gates, and one agent outlives
        // many prompts and many native retries.
        if (!agent.__pvpContinueWrapped && typeof agent.continue === "function") {
          const origContinue = agent.continue;
          const wrappedContinue = async function (
            this: LiveAgent,
            signal?: AbortSignal,
            continueOptions?: { queuedOnly?: boolean }
          ) {
            const envelope = controller.pendingFailureEnvelope;
            if (!envelope) {
              return origContinue.call(this, signal, continueOptions);
            }
            const proceed = await controller.awaitRetryGate(
              envelope.message,
              envelope.error,
              controller.lastUi,
              signal
            );
            if (!proceed) {
              const error = deniedRetryError();
              if (signal?.aborted) throw error;
              // Native abort must start before this owned continuation ends:
              // its cancelled result must yield, not enter transport recovery.
              void session.abort({ reason: error.message });
              return origContinue.call(this, signal?.aborted ? signal : AbortSignal.abort(error), continueOptions);
            }
            controller.recordRetryAttempt(controller.lastUi, envelope.error);
            return origContinue.call(this, signal, continueOptions);
          };
          agent.continue = wrappedContinue;
          agent.__pvpContinueWrapped = true;
          cleanups.push(() => {
            if (agent.continue === wrappedContinue) {
              agent.continue = origContinue;
              delete agent.__pvpContinueWrapped;
            }
          });
        }

        if (!agent.__pvpStreamWrapped && typeof agent.streamFn === "function") {
          const origStreamFn = agent.streamFn;
          agent.streamFn = function (this: LiveAgent, model: unknown, context: unknown, streamOptions?: unknown) {
            const optionsRecord = (streamOptions ?? {}) as Record<string, unknown>;
            const pvpActive = controller.enabled;
            const requestSignal = optionsRecord.signal as AbortSignal | undefined;
            const baseFetch =
              (optionsRecord.fetch as typeof fetch | undefined) ??
              (globalThis.fetch as typeof fetch).bind(globalThis);
            const contentTypeOf = (response: Response): string => {
              try { return response.headers?.get?.("content-type") ?? ""; } catch { return ""; }
            };
            // One envelope per *failed HTTP response*: a later transport
            // retry is a new failure and therefore a new gate even when the
            // error text is identical. The envelope is cleared on success.
            let failure: string | undefined;
            let attemptStatus = 0;
            let attemptContentType = "";
            let envelope: object | undefined;
            let parkedBodyRead: Promise<void> | undefined;
            const failFastAbort = new AbortController();
            let failFastTriggered = false;
            let failFastCause: PvpTransportFailure | undefined;
            const triggerFailFast = (cause: PvpTransportFailure) => {
              if (!pvpActive || failFastTriggered || requestSignal?.aborted) return;
              failFastTriggered = true;
              failFastCause = cause;
              failFastAbort.abort();
            };

            const wrappedFetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
              const signal = init?.signal ?? requestSignal;
              if (failFastTriggered) throw createPvpTransportAbortError();
              if (failure !== undefined) {
                // Wait for the bounded preview without holding the provider's
                // Response: the SDK has already received it and may consume it
                // while this runs. The preview only refines classification.
                if (parkedBodyRead) await parkedBodyRead;
                if (signal?.aborted) throw signal.reason;
                const gateEnvelope = envelope ?? {};
                const proceed = await controller.awaitRetryGate(
                  gateEnvelope, failure, controller.lastUi, signal, false,
                  { status: attemptStatus, contentType: attemptContentType }
                );
                if (!proceed) {
                  const error = deniedRetryError();
                  // Start native cancellation before the provider emits its abort,
                  // so the original turn yields instead of entering transport recovery.
                  // An already-cancelled signal belongs to a superseded run.
                  if (!requestSignal?.aborted) void session.abort({ reason: error.message });
                  throw error;
                }
                controller.recordRetryAttempt(controller.lastUi, failure);
                failure = undefined;
                envelope = undefined;
                parkedBodyRead = undefined;
              }
              let response: Response;
              try {
                response = await baseFetch(input as string, init);
              } catch (error) {
                // An unreachable endpoint never yields a Response; that is the
                // "station closed" case the watch dog has to see.
                failure = error instanceof Error ? error.message : String(error);
                attemptStatus = 0;
                attemptContentType = "";
                envelope = {};
                controller.noteFailedEnvelope(envelope, failure, attemptStatus, attemptContentType);
                triggerFailFast({ status: 0, statusText: "", networkMessage: failure });
                throw error;
              }
              if (!response.ok) {
                attemptStatus = response.status;
                attemptContentType = contentTypeOf(response);
                failure = `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`;
                envelope = {};
                controller.noteFailedEnvelope(envelope, failure, attemptStatus, attemptContentType);
                // Never await the returned promise here: a clone's cancel may
                // wait for the original reader, which the native provider owns.
                const previewRead = readFailureBodyPreview(response, signal);
                parkedBodyRead = previewRead
                  .then(preview => {
                    if (envelope === undefined) return;
                    failure = failureEvidenceFromResponse(response.status, response.statusText, preview);
                    // A mislabelled JSON header must not hide an HTML body:
                    // clear it when the bounded preview is not JSON.
                    const trimmed = preview?.trimStart() ?? "";
                    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) attemptContentType = "";
                    if (envelope) controller.noteFailedEnvelope(envelope, failure, attemptStatus, attemptContentType);
                  })
                  .catch(() => undefined);
                if (isRetryableTransportStatus(response.status)) {
                  triggerFailFast({
                    status: response.status,
                    statusText: response.statusText ?? "",
                    preview: previewRead,
                  });
                }
              }
              return response;
            };

            const modelIdentity = readModelIdentity(model);
            let providerAbort: AbortController | undefined;
            let detachHostAbort = () => {};
            const nextOptions: Record<string, unknown> = { ...optionsRecord, fetch: wrappedFetch };
            if (pvpActive) {
              // Every provider gets the host's first-failure retry path:
              // StreamOptions flags stop built-in transport retries where the
              // provider reads them, while wrappedFetch + wrapFailFastStream
              // enforce the same boundary for every fetch-based provider.
              nextOptions.maxHttpAttempts = 1;
              if (modelIdentity.api === "openai-codex-responses") {
                nextOptions.codexSseMaxAttempts = 1;
              }
              const controllerAbort = new AbortController();
              providerAbort = controllerAbort;
              if (requestSignal) {
                if (requestSignal.aborted) {
                  controllerAbort.abort(requestSignal.reason);
                } else {
                  const onHostAbort = () => controllerAbort.abort(requestSignal.reason);
                  requestSignal.addEventListener("abort", onHostAbort, { once: true });
                  detachHostAbort = () => requestSignal.removeEventListener("abort", onHostAbort);
                }
              }
              nextOptions.signal = controllerAbort.signal;
              nextOptions.providerRetryWait = async (
                _delayMs: number,
                waitSignal?: AbortSignal
              ): Promise<void> => {
                if (waitSignal?.aborted) throw waitSignal.reason ?? createPvpTransportAbortError();
                if (requestSignal?.aborted) throw requestSignal.reason ?? createPvpTransportAbortError();
                // Any provider-internal retry wait is a failed wire attempt that
                // must be handed to OMP's native retry loop. Trigger the same
                // synthetic fail-fast used by wrappedFetch and interrupt the
                // provider's own retry loop with a retryable transient error.
                if (!failFastTriggered) {
                  triggerFailFast({
                    status: 503,
                    statusText: "Service Unavailable",
                    networkMessage: "provider transport retry deferred to PVP",
                  });
                }
                throw new Error("HTTP 503 provider transport retry deferred to PVP");
              };
            }
            let origStream: unknown;
            try {
              origStream = origStreamFn.call(this, model, context, nextOptions);
            } catch (error) {
              detachHostAbort();
              throw error;
            }
            if (!pvpActive || !providerAbort) return origStream;
            if (!pvpActive || !providerAbort) return origStream;
            const failFastOptions: FailFastStreamOptions = {
              model,
              hostSignal: requestSignal,
              providerAbort,
              detachHostAbort,
              failureSignal: failFastAbort.signal,
              failureCause: () => failFastCause,
            };
            // OMP 19.x may return a Promise that resolves to the provider
            // stream (provider in-flight slots/auth setup). Wrap the resolved
            // stream too, otherwise fail-fast has no stream to synthesize on.
            const maybePromise = origStream as { then?: unknown } | null | undefined;
            if (maybePromise && typeof maybePromise.then === "function") {
              return Promise.resolve(origStream).then(
                (resolved) => wrapFailFastStream(resolved, failFastOptions),
                (error) => {
                  detachHostAbort();
                  throw error;
                }
              );
            }
            return wrapFailFastStream(origStream, failFastOptions);
          };
          agent.__pvpStreamWrapped = true;
          cleanups.push(() => {
            agent.streamFn = origStreamFn;
            delete agent.__pvpStreamWrapped;
          });
        }
      }
      return origPrompt.call(this, text, promptOptions);
    };

    cleanups.push(() => {
      sessionProto.prompt = origPrompt;
    });
  }

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    for (const c of cleanups.splice(0).reverse()) {
      try {
        c();
      } catch {
        // Ignore teardown failures: restoring a patch must never throw.
      }
    }
  };
  activeHookCleanup = cleanup;
  return Object.assign(cleanup, { ready });
}

export function getPvpArgumentCompletions(prefix: string): Array<{ value: string; label: string }> | null {
  const normalizedPrefix = prefix.trim().toLowerCase();
  const values = PVP_ARGUMENT_COMPLETIONS.filter((value) => value.startsWith(normalizedPrefix));
  return values.length > 0 ? values.map((value) => ({ value, label: value })) : null;
}
