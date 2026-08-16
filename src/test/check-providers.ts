import { loadKeys, mergeCustomProviders, resolveTemplates } from "../config/keys.js";
import { DEFAULT_PROVIDERS } from "../config/providers.js";
import { QuotaTracker } from "../quota.js";
import { Router } from "../router/router.js";
import { InProcessApi } from "../tui/client.js";

const keys = loadKeys();
const providers = resolveTemplates(mergeCustomProviders(DEFAULT_PROVIDERS, keys.customProviders), keys);
const quota = new QuotaTracker();
const router = new Router(providers, quota, (p) => keys.hasKey(p));
const api = new InProcessApi({ router, quota, keys, projectRoot: process.cwd(), permissions: new Map() });

const configured = router.configuredProviders();
if (configured.length === 0) {
  console.log("no providers configured - use /connect in the TUI or add keys to keys.json / .env");
  process.exit(1);
}

console.log(`checking ${configured.length} configured providers...\n`);

let ok = 0;
let failed = 0;

for (const provider of configured) {
  const top = [...provider.models].sort((a, b) => b.quality - a.quality)[0];
  let out = "";
  let latency = 0;
  const t0 = Date.now();
  try {
    for await (const ev of api.chat({
      messages: [{ role: "user", content: "Reply with exactly: OK" }],
      model: top.id,
      strategy: "cheapest",
      agent: false,
    })) {
      if (ev.type === "delta") out += ev.content;
    }
    latency = Date.now() - t0;
    const clean = out.trim();
    if (clean.length > 0) {
      ok++;
      console.log(`  ok    ${provider.id.padEnd(14)} ${top.id.padEnd(46)} ${String(latency).padStart(5)}ms  "${clean.slice(0, 30)}"`);
    } else {
      failed++;
      console.log(`  FAIL  ${provider.id.padEnd(14)} ${top.id.padEnd(46)} empty response (${latency}ms)`);
    }
  } catch (e) {
    failed++;
    latency = Date.now() - t0;
    console.log(`  FAIL  ${provider.id.padEnd(14)} ${top.id.padEnd(46)} ${String(latency).padStart(5)}ms  ${(e instanceof Error ? e.message : String(e)).slice(0, 110)}`);
  }
}

console.log(`\n${ok} ok, ${failed} failed`);
if (failed > 0) process.exit(1);