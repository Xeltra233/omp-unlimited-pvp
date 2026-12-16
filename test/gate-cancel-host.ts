import * as sdk from "@oh-my-pi/pi-coding-agent";
import { cfgRetryMaxRetries } from "@oh-my-pi/pi-coding-agent/session/settings";

const say = (event: string): void => { process.stderr.write(`GATE_CANCEL_EVENT ${event}\n`); };

export default function gateCancelHost(pi: sdk.ExtensionAPI): void {
  pi.on("before_agent_start", (_event, ctx) => {
    const host = sdk as typeof sdk & { SettingsManager: { create(cwd: string): sdk.Settings } };
    say(`limit=${host.SettingsManager.create(ctx.cwd).rawValue(cfgRetryMaxRetries)}`);
  });
  pi.registerProvider("gate-cancel-fixture", {
    baseUrl: process.env.PVP_GATE_CANCEL_URL,
    apiKey: "fixture-not-a-secret",
    api: "openai-completions",
    models: [{
      id: "main", name: "Main", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 32000, maxTokens: 128,
    }],
  });

  pi.on("session_start", async () => {
    await pi.setActiveTools([]);
    say("ready");
  });
}
