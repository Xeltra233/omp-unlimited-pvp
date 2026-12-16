import assert from "node:assert/strict";
import { AgentSession, AuthStorage, Settings, SessionManager, createAgentSession } from "@oh-my-pi/pi-coding-agent";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai";
import * as catalog from "@oh-my-pi/pi-catalog";
import pvp from "../src/index.ts";
import { cfgRetry, cfgRetryMaxRetries, cfgRetryFallbackChains, cfgRetryEnabled } from "@oh-my-pi/pi-coding-agent/session/settings";

import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Windows can keep the SDK's working directory open until process exit.
if (process.argv[2] !== "--isolated") {
  const work = await mkdtemp(join(tmpdir(), "pvp-native-"));
  try {
    const child = Bun.spawn([process.execPath, import.meta.path, "--isolated"], {
      cwd: work, env: { ...process.env, PI_CODING_AGENT_DIR: work, PI_OFFLINE: "1" },
      stdout: "inherit", stderr: "inherit", stdin: "ignore",
    });
    assert.equal(await child.exited, 0, "native SDK session must exit cleanly");
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  process.exit(0);
}

const originalPrompt = AgentSession.prototype.prompt;
await Settings.init({ inMemory: true });
const settings = Settings.isolated({
  "retry.enabled": true, "retry.maxRetries": 3, "retry.baseDelayMs": 8,
  "retry.maxDelayMs": 2000, "retry.modelFallback": true,
});
const baseline = cfgRetry.get(settings);
const model = catalog.getBundledModel("openai", "gpt-4o");
assert(model, "bundled fixture model exists");
const authStorage = await AuthStorage.create(":memory:");
authStorage.keys.setRuntime(model.provider, "fixture-not-a-secret");
const { session, extensionsResult } = await createAgentSession({
  cwd: process.cwd(), agentDir: process.cwd(), settings, model,
  sessionManager: SessionManager.inMemory(), extensions: [pvp],
  disableExtensionDiscovery: true, enableMCP: false, enableLsp: false, enableIrc: false,
  skipPythonPreflight: true, toolNames: [], skills: [], rules: [], contextFiles: [],
  promptTemplates: [], slashCommands: [], authStorage, cacheWarming: "off",
});
assert.equal(extensionsResult.errors.length, 0);
assert(session.extensionRunner?.getCommand("pvp"), "extension really loaded");
let attempts = 0;
let failures = 6;
let abortOnRetry = false;
let aborted: Promise<void> | undefined;
const nativeRetries: Array<{ attempt: number; maxAttempts: number; delayMs: number }> = [];
const models: string[] = [];
let fallbackApplied = false;
session.subscribe(event => {
  if (event.type === "retry_fallback_applied") fallbackApplied = true;
  if (event.type === "auto_retry_start") {
    nativeRetries.push({ attempt: event.attempt, maxAttempts: event.maxAttempts, delayMs: event.delayMs });
    if (abortOnRetry) {
      abortOnRetry = false;
      queueMicrotask(() => { aborted = session.abort(); });
    }
  }
});
session.agent.streamFn = model => {
  models.push(model.id);
  const stream = new AssistantMessageEventStream();
  queueMicrotask(() => {
    attempts++;
    assert(attempts < 30, "bounded test: runaway native retry");
    const failed = attempts <= failures;
    const message: any = {
      role: "assistant", content: failed ? [] : [{ type: "text", text: "fixture ok" }],
      api: model.api, provider: model.provider, model: model.id,
      stopReason: failed ? "error" : "stop", errorMessage: failed ? "503 Service unavailable" : undefined,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: Date.now(),
    };
    stream.push(failed ? { type: "error", reason: "error", error: message } : { type: "done", reason: "stop", message });
    stream.end();
  });
  return stream;
};
const streamFn = session.agent.streamFn;
const continueFn = session.agent.continue;
const users = () => session.agent.state.messages.filter(message => message.role === "user").length;
try {
  await session.prompt("/pvp on");
  assert.deepEqual(cfgRetry.get(settings), { ...baseline, maxRetries: 999999 });
  assert.equal(AgentSession.prototype.prompt, originalPrompt);
  assert.equal(session.agent.continue, continueFn);
  assert.equal(session.agent.streamFn, streamFn, "PVP leaves the provider stream function untouched");

  await session.prompt("persistent fixture");
  await session.waitForIdle();
  assert.equal(attempts, 7);
  const persistentAttempts = attempts;
  assert.equal(nativeRetries.length, 6);
  assert(nativeRetries.every(event => event.maxAttempts === 999999 && event.delayMs > 0));
  assert.deepEqual(nativeRetries.map(retry => retry.attempt), [1, 2, 3, 4, 5, 6]);
  assert.equal(users(), 1, "native retries do not resend user messages");
  assert.equal(session.agent.streamFn, streamFn);

  await session.prompt("/pvp 1");
  attempts = 0; failures = 2;
  await session.prompt("one fixture");
  await session.waitForIdle();
  assert.equal(attempts, 3, "OMP retries the native provider stream through success");
  const limitedAttempts = attempts;
  assert.equal(users(), 2);
  assert.deepEqual(cfgRetry.get(settings), baseline, "limited mode restores the retry budget");

  await session.prompt("/pvp on");
  attempts = 0; failures = 20; abortOnRetry = true;
  await session.prompt("abort fixture");
  assert(aborted, "native retry triggered the abort");
  await aborted;
  await session.waitForIdle();
  assert(attempts < 20, "host cancellation stops OMP's retries");
  const stoppedAt = attempts;
  await Bun.sleep(10);
  assert.equal(attempts, stoppedAt, "no retry continues after native abort");

  await session.prompt("/pvp off");
  assert.deepEqual(cfgRetry.get(settings), baseline);
  assert.equal(users(), 3);
  const abortAttempts = attempts;

  cfgRetryEnabled.override(settings, false);
  await session.prompt("/pvp on");
  assert.equal(cfgRetryEnabled.get(settings), false);
  attempts = 0; failures = 1;
  await session.prompt("disabled fixture");
  await session.waitForIdle();
  assert.equal(attempts, 1, "PVP never retries a turn the host settled");
  await session.prompt("/pvp off");
  cfgRetryEnabled.override(settings, true);

  cfgRetryFallbackChains.override(settings, { "openai/gpt-4o": ["openai/gpt-4o-mini"] });
  await session.prompt("/pvp on");
  models.length = 0; attempts = 0; failures = 1;
  await session.prompt("native fallback fixture");
  await session.waitForIdle();
  assert(fallbackApplied);
  assert.deepEqual(models, ["gpt-4o", "gpt-4o-mini"]);
  assert.equal(session.model?.id, "gpt-4o-mini");
  assert.equal(users(), 5);
  assert.equal(cfgRetryMaxRetries.get(settings), 999999);
  console.log(JSON.stringify({ persistentAttempts, limitedAttempts, abortAttempts,
    nativeRetryEvents: nativeRetries.length, fallback: models, userMessages: users() }));
} finally {
  await session.dispose();
  authStorage.close();
}
assert.deepEqual(cfgRetry.get(settings), baseline, "shutdown restores the native budget");
console.log("shutdown cleanup PASS");
