import { loadKeys, mergeCustomProviders, resolveTemplates } from "../config/keys.js";
import { DEFAULT_PROVIDERS } from "../config/providers.js";
import { QuotaTracker } from "../quota.js";
import { Router } from "../router/router.js";

const keys = loadKeys();
const providers = resolveTemplates(mergeCustomProviders(DEFAULT_PROVIDERS, keys.customProviders), keys);
const quota = new QuotaTracker();
const router = new Router(providers, quota, (p) => keys.hasKey(p));

const models = router.allModels();
console.log(`sweeping ${models.length} models across ${providers.length} providers\n`);

let ok = 0;
let fail = 0;
const failures: string[] = [];

for (const model of models) {
  const provider = providers.find((p) => p.id === model.providerId)!;
  const key = keys.providerKey(provider);
  if (!key) continue;
  const t0 = Date.now();
  try {
    let r: Response;
    if (provider.kind === "gemini") {
      r = await fetch(`${provider.baseUrl}/models/${model.upstreamModel}:generateContent?key=${key}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Reply: OK" }] }], generationConfig: { maxOutputTokens: 10 } }),
      });
    } else {
      r = await fetch(`${provider.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: model.upstreamModel, messages: [{ role: "user", content: "Reply: OK" }], max_tokens: 10 }),
        signal: AbortSignal.timeout(45000),
      });
    }
    const ms = Date.now() - t0;
    if (r.ok) {
      ok++;
      console.log(`  ok    ${model.id.padEnd(52)} ${String(ms).padStart(5)}ms`);
    } else {
      fail++;
      failures.push(model.id);
      const body = (await r.text()).slice(0, 90).replace(/\n/g, " ");
      console.log(`  FAIL  ${model.id.padEnd(52)} ${String(ms).padStart(5)}ms  ${body}`);
    }
  } catch (e) {
    fail++;
    failures.push(model.id);
    console.log(`  ERR   ${model.id.padEnd(52)} ${e instanceof Error ? e.message.slice(0, 90) : String(e)}`);
  }
}

console.log(`\n${ok} ok, ${fail} failed`);
if (failures.length) console.log("failed:", failures.join(", "));