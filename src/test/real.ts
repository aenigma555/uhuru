import { loadKeys, mergeCustomProviders } from "../config/keys.js";
import { DEFAULT_PROVIDERS } from "../config/providers.js";
import { QuotaTracker } from "../quota.js";
import { Router } from "../router/router.js";
import { InProcessApi } from "../tui/client.js";

const keys = loadKeys();
const providers = mergeCustomProviders(DEFAULT_PROVIDERS, keys.customProviders);
const quota = new QuotaTracker();
const router = new Router(providers, quota, (p) => keys.hasKey(p));
const api = new InProcessApi({ router, quota, keys, projectRoot: process.cwd(), permissions: new Map() });

const configured = router.configuredProviders();
if (configured.length === 0) {
  console.error("no API keys configured - add keys to .env or keys.json");
  process.exit(1);
}
console.log(`providers configured: ${configured.map((p) => `${p.id} (${p.models.length})`).join(", ")}`);
console.log("");

async function run(label: string, opts: { messages: Array<{ role: string; content: string }>; model?: string; strategy?: string }): Promise<void> {
  console.log(`--- ${label} ---`);
  let text = "";
  let model = "";
  try {
    for await (const ev of api.chat(opts)) {
      text += ev.type === "delta" ? ev.content : "";
      model = ev.type === "delta" ? ev.model || model : model;
    }
    console.log(`model:  ${model}`);
    console.log(`reply:  ${text.slice(0, 200)}`);
  } catch (e) {
    console.error(`ERROR: ${e instanceof Error ? e.message : String(e)}`);
  }
  console.log("");
}

await run("auto strategy (should pick fastest free model)", {
  messages: [{ role: "user", content: "Say hello in exactly 5 words." }],
  strategy: "auto",
});

await run("quality strategy (reasoning-heavy task)", {
  messages: [{ role: "user", content: "Explain the difference between TCP and UDP in one sentence." }],
  strategy: "quality",
});

await run("reasoning keyword task (auto)", {
  messages: [{ role: "user", content: "Prove that the square root of 2 is irrational. Be concise." }],
  strategy: "auto",
});

await run("pinned groq/gpt-oss-120b", {
  messages: [{ role: "user", content: "What is 7 * 8? Reply with just the number." }],
  model: "groq/openai/gpt-oss-120b",
});

console.log("--- orchestration (agent mode) ---");
let agentText = "";
let agentModel = "";
const agentRuns: Array<{ status: string; task?: string; model?: string; output?: string }> = [];
try {
  for await (const ev of api.chat({
    messages: [
      {
        role: "user",
        content:
          "Compare TCP and UDP. Use subagents: one to explain TCP, one to explain UDP, then give me a 3-sentence summary.",
      },
    ],
    strategy: "balanced",
    agent: true,
  })) {
    if (ev.type === "delta") {
      agentText += ev.content;
      agentModel = ev.model || agentModel;
    } else if (ev.type === "subagent") {
      agentRuns.push({ status: ev.status, task: ev.task, model: ev.model, output: ev.output });
    }
  }
  console.log(`orchestrator model: ${agentModel}`);
  for (const r of agentRuns) {
    if (r.status === "start") console.log(`  → subagent: ${r.task} (planned: ${r.model})`);
    if (r.status === "result") console.log(`  ✓ ${r.model} -> ${(r.output ?? "").slice(0, 120)}…`);
  }
  console.log(`synthesis: ${agentText.slice(0, 300)}`);
} catch (e) {
  console.error(`ERROR: ${e instanceof Error ? e.message : String(e)}`);
}
console.log("");

const q = await api.quota();
console.log("quota:");
for (const row of q) {
  console.log(`  ${row.provider.padEnd(10)} ${row.requestsInWindow}/${row.rpmLimit ?? "∞"} req blocked=${row.blocked}`);
}