import { render } from "ink";
import React from "react";
import { loadKeys, mergeCustomProviders, resolveTemplates } from "./config/keys.js";
import { DEFAULT_PROVIDERS } from "./config/providers.js";
import type { EngineOptions } from "./core/engine.js";
import { UsageHistory } from "./history.js";
import { QuotaTracker } from "./quota.js";
import { Router } from "./router/router.js";
import type { SessionState } from "./session.js";
import { debounced, loadJSON, migrateLegacyData, saveJSON } from "./storage.js";
import { HarnessApp } from "./tui/app.js";
import { InProcessApi } from "./tui/client.js";

async function main(): Promise<void> {
  migrateLegacyData();
  const keys = loadKeys();
  const providers = resolveTemplates(mergeCustomProviders(DEFAULT_PROVIDERS, keys.customProviders), keys);
  const quota = new QuotaTracker();
  const router = new Router(providers, quota, (p) => keys.hasKey(p));
  const history = new UsageHistory(100, "history.json");
  const engine: EngineOptions = {
    router,
    quota,
    keys,
    history,
    projectRoot: process.cwd(),
    permissions: new Map(),
  };

  const loadedSession = loadJSON<SessionState>("session.json");
  const session: SessionState = {
    messages: [],
    strategy: "auto",
    orchestrate: false,
    ...(loadedSession ?? {}),
  };
  const persistSession = debounced(() => saveJSON("session.json", session));

  const configured = router.configuredProviders();
  console.log("");
  console.log("  uhuru — intelligence, free.");
  console.log("  free-model AI harness");
  console.log(
    configured.length
      ? `  providers: ${configured.map((p) => p.id).join(", ")} (${router.allModels().length} models)`
      : "  no API keys found - create keys.json or .env (see README)",
  );
  console.log(
    session.messages.length
      ? `  session restored: ${session.messages.length} messages (${session.strategy}${session.orchestrate ? "·agent" : ""})`
      : "  fresh session",
  );
  console.log(`  project: ${session.project ?? process.cwd()}`);
  console.log("");

  const instance = render(
    React.createElement(HarnessApp, {
      api: new InProcessApi(engine),
      initialMessages: session.messages,
      initialStrategy: session.strategy,
      initialPinned: session.pinned,
      initialOrchestrate: session.orchestrate,
      initialProject: session.project ?? process.cwd(),
      onSessionChange: (s) => {
        Object.assign(session, s);
        persistSession.run();
      },
    }),
  );
  await instance.waitUntilExit();
  persistSession.flush();
  history.flush();
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});