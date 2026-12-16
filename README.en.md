# omp-unlimited-pvp

Unlimited automatic retry plugin specifically crafted for **oh-my-pi (OMP)** with switchable anti-fallback model locking, zero-cooldown scheduling, and first-failure handoff to OMP native retry for every provider API dispatched through `agent.streamFn`.

Enter `/pvp` to raise the native retry budget, disable base backoff and model fallback chains, and retry in place until success or user cancellation. Use `/pvp fallback off` when native host fallback should remain available; use `/pvp retry native` when the host's native backoff wait should remain (default `fast` is zero-delay). With PVP enabled, every model's `streamFn` gets first-failure handoff: `maxHttpAttempts: 1` (`openai-codex-responses` also gets `codexSseMaxAttempts: 1`), a wrapped `fetch` that aborts provider-internal retries on the first retryable transport failure (408/429/5xx or network error) and synthesizes a retryable error event, and a `providerRetryWait` that rejects immediately instead of sleeping; streams returned asynchronously as Promises by OMP 19.x are wrapped after resolution. OMP's native recovery then takes over the failure instead of leaving a provider error in the chat. See the implementation limits below.

## Compatibility (v0.3.11)

Development dependencies are pinned to **OMP 19.3.0**, verified with **Bun 1.4.5** (OMP 19.3.0 requires Bun ≥1.4.4). v0.3.11 enables first-failure handoff on `agent.streamFn` for every model while PVP is active: it sets `maxHttpAttempts: 1` (and `codexSseMaxAttempts: 1` for `openai-codex-responses`), wraps `fetch` so the first retryable transport failure (408/429/≥500 or a fetch throw) triggers fail-fast, aborts the provider `signal`, and synthesizes an assistant error event with `errorStatus`/`errorMessage`; any provider calling `providerRetryWait` before an internal retry no longer sleeps and instead fails fast with `HTTP 503 provider transport retry deferred to PVP`. Both synchronous streams and the Promise-wrapped streams returned by OMP 19.x are wrapped after resolution; non-retryable failures such as 401/400 pass through unchanged without aborting or synthesis. The v0.3.9 `/pvp retry native|fast` toggle remains: default `fast` pins `retry.baseDelayMs`/`retry.maxDelayMs` to 0 while `native` stops overriding them so OMP's native 0.5/1/2/4/8s backoff applies, and both keep `retry.enabled`/`retry.maxRetries=999999`; `native` appends `· 原生退避` to the status, `fast` has no suffix. The v0.3.8 status-line approach remains: while PVP is enabled, a session-only runtime override temporarily selects the `custom` preset and inserts the native `status` segment before `mode` (after `mode` on right-side presets), rendering `pvp on · 拦截回退` / `pvp on · 放行回退`, preserving user segments/separator/`segmentOptions`, and restoring the previous status-line settings by provenance on `/pvp off` or counted-mode completion without writing user config; older hosts without the handles fall back to `ctx.ui.setStatus`. The v0.3.4 `/pvp fallback on|off` toggle remains: default `on` locks the model, while `off` only clears the plugin's own `retry.modelFallback`/`retry.fallbackChains` overrides and skips `retry_fallback_applied` restoration. The declared host range retains `>=18.1.14 <19.0.0` and adds only `19.3.0`; other 19.x versions are not treated as verified.

This v0.3.11 pass on OMP 19.3.0 covered typechecking and 68 passing tests across the three affected files, adding assertions for synthetic first-failure errors, Promise-returning stream wrapping, `providerRetryWait` rejecting immediately without sleeping, 401/non-retryable pass-through, no transport-policy injection while PVP is off, and option assertions for every `providerApis` entry; v0.3.8–v0.3.10 runtime override, status-line notification/restoration, and legacy widget cleanup assertions still pass. Real OMP 19.6.1 TUI PTY text capture with local synthetic 503 fixtures covered both `openai-completions` and `anthropic-messages`: `openai-completions` with `native` showed `Retrying (1/999999)…` from the first 503 with roughly 431/978ms retry spacing, and default `fast` retried immediately after failure and succeeded; `anthropic-messages` handed off the first failure, captured `PVP: 请求失败，正在无延迟重试 (第 1 次)...`, and then succeeded. An SDK synthetic probe over bundled models verified first-failure handoff for openai-completions, openrouter, openai-responses, azure-openai-responses, openai-codex-responses, anthropic-messages, google-generative-ai, ollama-chat, devin-agent, bedrock-converse-stream, and google-vertex; cursor-agent returned 503 immediately through `providerRetryWait`; antigravity-acp was not completed without valid credentials; google-interactions, kiro-api, factory-droid-agent, gitlab-duo/agent, and apple-foundation-models lack bundled models and were only source-reviewed. No real provider was contacted; screenshot verification was not performed, and non-Fetch/WebSocket/CLI-internal retry paths were not verified in the real TUI.

A historical batch individually verified **29 releases in 18.x**: **18.1.14–18.1.22, 18.2.0–18.2.11, 18.3.0–18.3.5, 18.4.0–18.4.1**. 18.1.14 was the original lockfile version and that batch's verified floor. These older versions were not rerun in this pass, so historical evidence does not automatically cover the current changes. Runtime records below that do not explicitly name v0.3.7 remain evidence from earlier batches.

- Settings overrides adapt to the live session settings object via two channels: the legacy dotted-path `override`/`clearOverride` API, or the session's own `session.settings` instance using `writeValue`/`clearOverrideValue` with the SDK's genuine `retry.*` handles (`cfgRetry*`). No module-level singleton or synthetic handles are used, and no separate `config/registry` copy is looked up inside the plugin loader. A failed override only warns: the plugin still enables, because the continuation backstop does not depend on it. Deferred imports can no longer reinstall hooks after teardown.

Verification in an earlier standalone compatibility batch loaded the installed plugin with the real `omp` binary against a local synthetic provider: nine and twelve consecutive `upstream_http2_stream_error` failures both ended in success (retry 11 exceeded OMP's eight-continuation cap), counted mode, abort, unchanged model, and no duplicate user prompts. That result belongs only to that batch and does not automatically cover the current wiring changes or later native scenarios. External providers are not covered.

- Verified on the same live `session.settings`: in the default `fast` mode `/pvp on` applies all six `retry.*` values (`prov=runtime`) with one `PVP ON` notification and no spurious warning; `/pvp off` restores the six values exactly to baseline at the same scope (`retry.enabled=false/global`, all others `undefined/default`). After `/pvp retry native`, `retry.baseDelayMs`/`retry.maxDelayMs` are no longer runtime overrides while `retry.enabled`/`retry.maxRetries` stay pinned. Overrides are memory-only for the session and do not write the user's `config.yml` or `settings.json`.
- On the real bundled CLI, nine JSON 503 responses were followed by a successful 10th POST, with `prompt_result` completed and `agentInvoked` / `sessionSettled` true; each of the 10 POSTs carried exactly one user message. In that scenario `/pvp on` happened at startup before live binding and showed the host's 0.5/1/2/4/8s backoff, so it is not evidence of zero cooldown.
- On the real bundled CLI, an identical HTML 503 after recovery in the same turn parks again and the original request completes. A subsequent prompt in the same session also recovers from a new outage: three gates and five POSTs (503/503/200/503/200), each carrying the current user prompt exactly once.
- With real `abort_and_prompt`, the old ticket is `aborted`; the replacement parks independently, then completes through its own successful POST and `prompt_result completed`. The old request is not revived.
- The v0.3.2 cancellation regression uses the real OMP 18.4.1 RPC host and covers both SDK request waits and native continuation waits: `false` yields an `aborted` original ticket with `agentInvoked=true`, `sessionSettled=true`, and an idle session. Recovery cannot revive it during a 2.5-second observation; the next prompt completes through one POST 200 without duplication.

**Limits:** with PVP enabled, first-failure handoff covers every provider API dispatched through `agent.streamFn`, including built-in HTTP/SSE APIs, the custom API registry (as long as it honors the passed `options.fetch`/`providerRetryWait`), and OMP 19.x Promise streams; every provider-internal retry that calls `providerRetryWait` is cut off at its first wait. A few paths bypass `options.fetch` and stay outside unified interception: GitLab Duo workflow's 12-attempt WebSocket reconnect loop, retry/quota loops inside the antigravity CLI subprocess (the host may surface them as 429), and custom API plugins that ignore `options.fetch`; those paths still retry under provider policy before OMP retry begins. The non-Fetch Apple Foundation Models bridge surfaces the first error directly to the host, which then retries. The native retry budget is `999999`, not mathematical infinity. In default `fast` mode ordinary 503 base backoff is zero (`retry.baseDelayMs=0`), while `/pvp retry native` removes those two delay overrides and lets OMP's native 0.5/1/2/4/8s backoff govern the wait. Provider Retry-After, quota waits, rate-limit-specific backoff, context recovery, and similar paths remain governed by OMP. With `omp-wakeguard` installed and a gate parked, retries wait for the probe release; the `auto_retry_end` restart fallback uses a fixed 1.2s timer. Aborts and context overflows are always left to OMP. Zero delay means continuing immediately once the failure is observed, not identical dispatch timing every round.


---

## 🌟 Key Features

- ⚡ **Zero-Cooldown Immediate Retry**: Overrides `retry.baseDelayMs=0`/`retry.maxDelayMs=0` to bypass OMP's built-in exponential backoff (default 500ms base, doubling, 8s cap with 25% downward jitter), re-dispatching immediately after turn settle.
- ♾️ **Unlimited Retries**: Removes OMP's default retry limit, continuously retrying until success.
- 🛡️ **Native Anti-Fallback Protection**:
  - **Dynamic Runtime Overrides**: Adapts to the live session settings object via two channels — the legacy dotted-path `override`/`clearOverride` API, or the OMP 18.4 session `session.settings` instance using `writeValue`/`clearOverrideValue` with the SDK's genuine `retry.*` handles (`cfgRetry*`); no separate `config/registry` copy is looked up. Disables `retry.modelFallback`, clears `retry.fallbackChains`, and keeps `retry.enabled = true` for native in-place recovery.
  - **Model Locking & Restoration**: Snapshots the active model on agent start. If any unexpected `retry_fallback_applied` event is detected, it alerts the UI and forcibly switches back via `pi.setModel`. A live `pi.setModel` cancels old gates **before** performing the original operation; OMP has no `model_select` event, so this explicit cancellation is what prevents a stale `wait` from affecting the new model's run.
  - **Clean In-Memory Operation**: All overrides are cleared in memory upon disabling PVP or session shutdown (`session_shutdown`), leaving user configuration files untouched.
  - **No Error Message Pollution**: Avoids injecting dummy `"quota exceeded"` markers that would otherwise trigger OMP's `Flag.UsageLimit` and lock API credentials.
  - **Native Fallback Interception Toggle**: `/pvp fallback on` (default) blocks OMP native model fallback. `/pvp fallback off` clears the plugin's own `retry.modelFallback`/`retry.fallbackChains` overrides and skips the `retry_fallback_applied` model restoration, letting OMP's native fallback chain take over. Retry acceleration overrides (`enabled`/`maxRetries`/`baseDelayMs`/`maxDelayMs`) stay active.
  - **Retry Pacing Toggle**: `/pvp retry native|fast`, default `fast` (zero delay). `native` only removes the plugin's `retry.baseDelayMs`/`retry.maxDelayMs` overrides so OMP's native exponential backoff governs the wait; unlimited continuation, counted mode, and `/pvp fallback` are unaffected.
- 🚀 **Every-Provider First-Failure Handoff**: While PVP is active, every model's `streamFn` receives `maxHttpAttempts: 1` (plus `codexSseMaxAttempts: 1` for `openai-codex-responses`), wraps `fetch` to fail fast on the first retryable failure (408/429/5xx or network error) and synthesize a retryable error event with status, and makes `providerRetryWait` reject immediately so provider transports cannot sleep through hidden retries; non-retryable errors (401/400, etc.) pass through unchanged.
- 🎯 **Dual Modes**:
  - **Persistent Mode (`/pvp` or `/pvp on`)**: Keeps retrying upon failures, remains enabled even after success.
  - **Counted Mode (`/pvp <n>`)**: Retries on failure without limit (failures are never counted); **automatically turns off after n successful turns** and restores OMP settings.
- 📌 **Native TUI Integration (Anti-Scroll)**:
  - PVP status is provided through the native `ctx.ui.setStatus` hook; while enabled, a session-only runtime override inserts the native status line's `status` segment before `mode` (after `mode` when it lives on the right side), so the indicator renders on the native status line with higher priority than the mode badge (including goal mode) next to `/vibe`'s `Vibe` mode badge without creating an extra `belowEditor` custom widget. User-customized status-line segments/separator/options are preserved and nothing is persisted; disabling PVP restores the prior status line. Hosts without the status-line setting handles fall back to the plain `ctx.ui.setStatus` hook status.
  - Uses lowercase glyphs (`pvp on` / `pvp <n>`) and neutral theme colors (`theme.fg("muted")` / `theme.fg("dim")`), and persistently shows the active native fallback policy (`拦截回退` / `放行回退`); `/pvp retry native` appends `· 原生退避`, following the native status style without promising pixel-identical results in every theme.
  - Status text stays pinned in the native status line while chat scrolls; the plugin also clears any stale same-key widget left by older versions to avoid duplicate rows.
  - Disabling PVP or completing counted mode restores the status-line runtime override, removes the native status marker, and clears stale widgets.
- 💬 **Minimalist Feedback**:
  - Direct and clean status notifications: `PVP ON`, `PVP <n>`, `PVP OFF`.
- 🛡️ **Safe Teardown & Abort**:
  - Aborting with `Ctrl+C` immediately cancels pending retries.
  - Full cleanup on `session_shutdown`.

---

## 📦 Installation

### Option 1: Install via Remote Git (Recommended)

```bash
omp install https://github.com/Xeltra233/omp-unlimited-pvp
# or via git prefix
omp install git:github.com/Xeltra233/omp-unlimited-pvp
```

Project scope works for marketplace sources only (`omp install --scope=project name@marketplace`). For local directories use `omp install <path>` below; for project-local installation use the proven plugin entries `omp plugin install` / `omp plugin link`.

### Option 2: Local Path Installation

```bash
omp install /path/to/omp-unlimited-pvp
# or run in project root
omp install .
```

### Option 3: Ephemeral Run

```bash
omp -e git:github.com/Xeltra233/omp-unlimited-pvp
# or with local path
omp -e /path/to/omp-unlimited-pvp
```

---

## 🚀 Usage

Inside OMP interactive shell, enter:

| Command | Mode | Notification | Behavior |
| :--- | :--- | :--- | :--- |
| `/pvp` | Persistent | `PVP ON` | Activates persistent infinite retry mode with anti-fallback protection; shows `pvp on` in the native status line. |
| `/pvp on` | Persistent | `PVP ON` | Explicit alias for `/pvp`. |
| `/pvp <n>` | Counted | `PVP <n>` | Unlimited retries on failure; **automatically disables after n successful turns (progress shown as `(x/n)`) and notifies `PVP OFF`**. |
| `/pvp fallback on\|off` | Fallback toggle | `PVP: 拦截/不拦截原生回退` | Default `on` intercepts OMP native model fallback; `off` lets the host's native fallback chain run. While enabled, toggling immediately updates the persistent status line to `pvp on · 拦截回退` / `pvp on · 放行回退`. `/pvp fallback` without a value only reports the current state. |
| `/pvp retry native\|fast` | Retry pacing toggle | `PVP: 重试使用原生退避（有等待）` / `PVP: 重试使用无延迟（fast）` | Default `fast` keeps zero-delay retries; `native` only removes the `retry.baseDelayMs`/`retry.maxDelayMs` overrides so OMP's native backoff wait applies, while unlimited continuation, counted mode, and fallback interception stay intact. While enabled, toggling immediately updates the persistent status line (`native` appends `· 原生退避`); `/pvp retry` without a value only reports the current state. |
| `/pvp off` | Disabled | `PVP OFF` | Disables PVP, clears pending retries, restores the status-line runtime override, clears the native status marker and stale widgets, and restores original OMP settings. |

### Argument Completion

Type `/pvp ` and press `Tab` to autocomplete `on`, `off`, `fallback on`, `fallback off`, `retry native`, `retry fast`.

---

## 🔍 How It Works

1. **Native In-Place Retry**: When PVP is enabled, the plugin hooks into the underlying agent execution loop. Upon error, it removes the failed assistant message and retries in place (`agent.continue()`). When the native chain cannot continue (budget exhausted, error classified non-retryable, fallback path settled first), a `session_stop` continuation takes over; only as a last resort does the plugin restart the turn with one hidden `display: false` message, so no duplicate user messages or retry noise reach the transcript.
2. **Anti-Fallback & Retry Pacing (Toggleable)**: Writes in-memory overrides through whichever channel the running OMP version supports: retry chain enabled and attempt cap lifted (`retry.maxRetries = 999999`); in the default `fast` mode it also pins retry delay to zero (`retry.baseDelayMs`/`retry.maxDelayMs = 0`), while `/pvp retry native` clears those two delay overrides so OMP's native backoff applies. By default it also disables `retry.modelFallback`, clears `retry.fallbackChains`, and intercepts `retry_fallback_applied` restoration to lock the selected model; `/pvp fallback off` removes those two fallback overrides and the model-restoration interception so native fallback settings and chains apply again. The `fallback` and `retry` toggles are independent. Overrides are an accelerator; if they cannot be written, PVP still enables and the continuation backstop keeps turns alive. For `openai-completions` (and `openrouter` on the completions adaptor), while PVP is enabled it also passes `maxHttpAttempts: 1` to `streamFn`, skipping the provider transport's 6 internal attempts so the first HTTP failure enters OMP's native retry with the `fast`/`native` pacing above and triggers OMP's `Retrying (N/999999)` countdown and PVP counting; other APIs ignore that option and still retry at the transport layer first.
3. **Live Status Synchronization**: `ctx.ui.setStatus` supplies the status text, routed into the native status line's `status` segment (before `mode` on the left, after it on right-side presets; next to `/vibe`) through a session-only runtime override; it persistently shows the current mode and fallback policy (e.g. `pvp on · 拦截回退`, `pvp 3 · 放行回退 (1/3)`), appends `· 原生退避` in `native` retry mode, updates live on retries and `/pvp fallback`/`/pvp retry` toggles, and appends `(第 X 次重试)` during retries.
4. **Lifecycle & Completion**: Resets retry count to zero upon successful turn completion (`stop` / `length`). In counted mode (`/pvp <n>`), increments the success counter and automatically turns off once n successes are reached.
5. **Optional Wake-Guard Coordination** (nothing changes if it is not installed): when `omp-wakeguard` is loaded alongside, PVP synchronously publishes one gate request on the event-bus channel `omp-wakeguard:before-retry:v1` before every native retry:

   ```text
   PvpRetryGateRequest = {
     version: 1;
     errorMessage: string;
     model?: { provider: string; id: string; api: string; baseUrl: string };
     signal: AbortSignal;
     status?: number;           // HTTP status of THIS failed attempt, never an older response
     contentType?: string;      // content-type of THIS failed response (for structured-error classification)
     wait?: Promise<boolean>;   // assigned synchronously by the listener only
   }
   ```

   The `options.fetch` wrapper captures `status` / `contentType` on the **same failed attempt's same HTTP response** (a bounded body preview refines JSON-vs-HTML); they are never inherited from an earlier response, and when no HTTP Response is available both fields stay absent so the wake guard cannot fall back to stale metadata. This lets it tell "server is alive, JSON error — keep retrying natively (no park)" from "a JSON content-type header mislabelling an HTML outage page — clear the header and keep parking and probing".

   - No listener assigns `wait`: PVP retries exactly as before (zero behaviour change; this is the state without the wake guard).
   - `wait` still pending: the current run parks in place — the context is not omitted, no retry is counted, the counted-mode success counter does not move; once the wake guard proves the endpoint is back it calls `resolve(true)` and the same run continues its native retry.
   - Dispatchers for the same failure share the wait. A new failed attempt after recovery opens a new gate even when its error text is identical; it cannot reuse the earlier release result.
   - `resolve(false)`: ends this run through native host cancellation and completes its lifecycle; PVP stays enabled and the success count/mode are untouched. An already-aborted or superseded signal does not cancel the host again.
   - Rejection: cancels this run and shows the fixed notice `PVP: 看门狗探测失败，本次不重试` without echoing any error text that may contain secrets.
   - `signal` aborts on `/pvp off`, user abort, **model switch**, session switch/fork/tree walk, `session_shutdown`, and a new prompt; a cancelled gate never revives an old run even if it calls `resolve(true)` later (PVP discards stale `wait`s via an epoch counter). A model switch means the active model's `provider`/`id`/`baseUrl` changed: OMP has no `model_select`, so the wake guard handles `session_switch` (the model-epoch boundary) by both `bindModel` (clearing response metadata on a real change) and `cancelGate`, preventing an old model's failure evidence from being attributed to the new one.
   - The wake guard loads as `off`; only an explicit `/wakeguard on` enables it, and it probes **immediately once**, then on a default cadence of `600000` ms (10 minutes), adjustable via `/wakeguard interval`.
   - The probe is a single **credential-free `GET <baseUrl>/models`** with a hard timeout. It proves the endpoint answers — it **cannot prove the model itself works** (auth, quota and model state are out of scope); the native retry remains the real arbiter after recovery.
   - Classification boundary: structured `401` / `403` / `429` / `503` JSON responses are **provider errors** — the API is alive, so PVP keeps retrying natively and the wake guard does not park. Only unstructured error pages (e.g. gateway HTML) or transport/network failures trigger the park-and-probe path.
   - The coordination depends on the event bus only: it does not touch OMP settings or credentials and does not change `retry.enabled` semantics.

---

## 🛠️ Development & Testing

```bash
# Run unit tests
bun test

# Native RPC cancellation regression: request and continuation waits
bun run test:gate-cancel

# Run TypeScript typecheck
bun run typecheck

# Production build
bun run build
```

The cancellation regression starts the real bundled CLI from the project dependency against temporary loopback HTTP/SSE endpoints. Set `OMP_EXECUTABLE` to use the installed OMP executable instead. It checks terminal results, session settlement, no revival after recovery, a successful new prompt, and process/port cleanup; it never contacts a real provider.

OMP 19.3.0 rejects `--no-tools` together with explicit `-e` extensions. The cancellation fixture instead loads its extension and calls `pi.setActiveTools([])`, still offering no tools to the model. The SDK smoke uses an in-memory fixture credential and disables cache warming; no real API key is required.

---

## 📄 License

[MIT License](LICENSE)
