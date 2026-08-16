import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeyStore } from "../config/keys.js";
import type { EngineOptions } from "../core/engine.js";
import { resolvePath } from "../core/tools.js";
import { UsageHistory } from "../history.js";
import { createMockProvider } from "../mock/provider.js";
import { stripProviderExtensions } from "../providers/openai.js";
import { QuotaTracker } from "../quota.js";
import { Router } from "../router/router.js";
import { loadJSON, saveJSON } from "../storage.js";
import { InProcessApi } from "../tui/client.js";
import type { Provider } from "../types.js";

let passed = 0;
let failed = 0;

function check(name: string, cond: boolean, detail?: string): void {
  if (cond) {
    passed++;
    console.log(`  ok   ${name}`);
  } else {
    failed++;
    console.error(`  FAIL ${name}${detail ? ` - ${detail}` : ""}`);
  }
}

async function main(): Promise<void> {
  console.log("uhuru smoke test\n");

  const mockA = await createMockProvider({ name: "mock-a", modelId: "mock-a/model", maxOk: 2 });
  const mockB = await createMockProvider({ name: "mock-b", modelId: "mock-b/model" });

  const providers: Provider[] = [
    {
      id: "mock-a",
      name: "Mock A",
      kind: "openai",
      baseUrl: mockA.url,
      keyEnv: "MOCK_A_KEY",
      models: [
        {
          id: "mock-a/model",
          providerId: "mock-a",
          upstreamModel: "mock-a/model",
          contextWindow: 4096,
          quality: 2,
          speed: 3,
          supportsTools: true,
          supportsVision: false,
          reasoning: false,
          freeRpm: 10,
        },
      ],
    },
    {
      id: "mock-b",
      name: "Mock B",
      kind: "openai",
      baseUrl: mockB.url,
      keyEnv: "MOCK_B_KEY",
      models: [
        {
          id: "mock-b/model",
          providerId: "mock-b",
          upstreamModel: "mock-b/model",
          contextWindow: 4096,
          quality: 2,
          speed: 2,
          supportsTools: true,
          supportsVision: false,
          reasoning: false,
        },
      ],
    },
  ];

  const keys = new KeyStore({ keys: { MOCK_A_KEY: "a", MOCK_B_KEY: "b" }, customProviders: [] });
  const quota = new QuotaTracker();
  const router = new Router(providers, quota, (p) => keys.hasKey(p));
  const engine: EngineOptions = { router, quota, keys, projectRoot: process.cwd(), permissions: new Map() };
  const api = new InProcessApi(engine);

  const models = await api.models();
  check("models() lists both providers", models.length === 2, `got ${models.length}`);

  const provs = await api.providers();
  check("providers() lists both providers", provs.length === 2, `got ${provs.length}`);

  async function send(text: string): Promise<{ text: string; model: string }> {
    let acc = "";
    let model = "";
    for await (const ev of api.chat({
      messages: [{ role: "user", content: text }],
      strategy: "balanced",
    })) {
      acc += ev.type === "delta" ? ev.content : "";
      model = ev.type === "delta" ? ev.model || model : model;
    }
    return { text: acc, model };
  }

  const first = await send("hi");
  check("first request routes to mock-a", first.model === "mock-a/model", first.model);
  check("first reply has content", first.text.includes("reply from mock-a"), first.text);

  const second = await send("hi again");
  check("second request still mock-a", second.model === "mock-a/model", second.model);

  const third = await send("hi third");
  check("third request failed over to mock-b after 429", third.model === "mock-b/model", third.model);
  check("mock-a served exactly 2 requests", mockA.okCount() === 2, `served ${mockA.okCount()}`);
  check("mock-b served 1 request", mockB.okCount() === 1, `served ${mockB.okCount()}`);

  const q = await api.quota();
  const a = q.find((x) => x.provider === "mock-a");
  check("mock-a is in cooldown after failure", a?.blocked === true, JSON.stringify(a));
  const b = q.find((x) => x.provider === "mock-b");
  check("mock-b is healthy", b?.blocked === false, JSON.stringify(b));

  let directText = "";
  let directModel = "";
  for await (const ev of api.chat({
    messages: [{ role: "user", content: "stream check" }],
    strategy: "balanced",
  })) {
    directText += ev.type === "delta" ? ev.content : "";
    directModel = ev.type === "delta" ? ev.model || directModel : directModel;
  }
  check("streaming accumulates full reply", directText.includes("reply from mock-b"), directText);
  check("streaming reports model", directModel === "mock-b/model", directModel);

  const mockC = await createMockProvider({ name: "mock-c", modelId: "mock-c/model" });
  const mockD = await createMockProvider({ name: "mock-d", modelId: "mock-d/model" });

  const tpmProviders: Provider[] = [
    {
      id: "mock-c",
      name: "Mock C",
      kind: "openai",
      baseUrl: mockC.url,
      keyEnv: "MOCK_C_KEY",
      models: [
        {
          id: "mock-c/model",
          providerId: "mock-c",
          upstreamModel: "mock-c/model",
          contextWindow: 4096,
          quality: 3,
          speed: 3,
          supportsTools: true,
          supportsVision: false,
          reasoning: false,
          freeRpm: 1000,
          freeTpm: 2,
        },
      ],
    },
    {
      id: "mock-d",
      name: "Mock D",
      kind: "openai",
      baseUrl: mockD.url,
      keyEnv: "MOCK_D_KEY",
      models: [
        {
          id: "mock-d/model",
          providerId: "mock-d",
          upstreamModel: "mock-d/model",
          contextWindow: 4096,
          quality: 3,
          speed: 2,
          supportsTools: true,
          supportsVision: false,
          reasoning: false,
        },
      ],
    },
  ];

  const tpmKeys = new KeyStore({ keys: { MOCK_C_KEY: "c", MOCK_D_KEY: "d" }, customProviders: [] });
  const tpmQuota = new QuotaTracker();
  const tpmRouter = new Router(tpmProviders, tpmQuota, (p) => tpmKeys.hasKey(p));
  const tpmApi = new InProcessApi({ router: tpmRouter, quota: tpmQuota, keys: tpmKeys, projectRoot: process.cwd(), permissions: new Map() });

  async function tpmSend(text: string): Promise<string> {
    let model = "";
    for await (const ev of tpmApi.chat({ messages: [{ role: "user", content: text }], strategy: "balanced" })) {
      model = ev.type === "delta" ? ev.model || model : model;
    }
    return model;
  }

  check("tpm request 1 -> mock-c", (await tpmSend("aa")) === "mock-c/model");
  check("tpm request 2 -> mock-c (fits in 2-token budget)", (await tpmSend("bb")) === "mock-c/model");
  check("tpm request 3 fails over to mock-d (budget exceeded)", (await tpmSend("cc")) === "mock-d/model");
  check("mock-c served exactly 2 (tpm-limited)", mockC.okCount() === 2, `served ${mockC.okCount()}`);

  const tpmQ = await tpmApi.quota();
  const c = tpmQ.find((x) => x.provider === "mock-c");
  check("mock-c blocked by tpm (not rpm)", c?.blocked === true && c.reason === "tpm", JSON.stringify(c));

  const mockE = await createMockProvider({ name: "mock-e", modelId: "mock-e/model" });
  const mockF = await createMockProvider({ name: "mock-f", modelId: "mock-f/model" });
  const tieProviders: Provider[] = [
    {
      id: "mock-e",
      name: "Mock E",
      kind: "openai",
      baseUrl: mockE.url,
      keyEnv: "MOCK_E_KEY",
      models: [
        {
          id: "mock-e/model",
          providerId: "mock-e",
          upstreamModel: "mock-e/model",
          contextWindow: 4096,
          quality: 3,
          speed: 3,
          supportsTools: true,
          supportsVision: false,
          reasoning: false,
        },
      ],
    },
    {
      id: "mock-f",
      name: "Mock F",
      kind: "openai",
      baseUrl: mockF.url,
      keyEnv: "MOCK_F_KEY",
      models: [
        {
          id: "mock-f/model",
          providerId: "mock-f",
          upstreamModel: "mock-f/model",
          contextWindow: 4096,
          quality: 3,
          speed: 3,
          supportsTools: true,
          supportsVision: false,
          reasoning: false,
        },
      ],
    },
  ];
  const tieKeys = new KeyStore({ keys: { MOCK_E_KEY: "e", MOCK_F_KEY: "f" }, customProviders: [] });
  const tieQuota = new QuotaTracker();
  const tieRouter = new Router(tieProviders, tieQuota, (p) => tieKeys.hasKey(p));
  const tieApi = new InProcessApi({ router: tieRouter, quota: tieQuota, keys: tieKeys, projectRoot: process.cwd(), permissions: new Map() });

  async function tiePick(text: string): Promise<string> {
    let model = "";
    for await (const ev of tieApi.chat({ messages: [{ role: "user", content: text }], strategy: "auto" })) {
      model = ev.type === "delta" ? ev.model || model : model;
    }
    return model;
  }
  const p1 = await tiePick("hi");
  const p2 = await tiePick("hi");
  const p3 = await tiePick("hi");
  const picks = [p1, p2, p3];
  check(
    "tied models rotate across requests",
    picks.filter((m) => m === "mock-e/model").length >= 1 &&
      picks.filter((m) => m === "mock-f/model").length >= 1,
    JSON.stringify(picks),
  );

  const mockOrch = await createMockProvider({ name: "mock-orch", modelId: "mock-orch/model", respondWithTool: true });
  const mockSub = await createMockProvider({ name: "mock-sub", modelId: "mock-sub/model" });

  const agentProviders: Provider[] = [
    {
      id: "mock-orch",
      name: "Mock Orch",
      kind: "openai",
      baseUrl: mockOrch.url,
      keyEnv: "MOCK_ORCH_KEY",
      models: [
        {
          id: "mock-orch/model",
          providerId: "mock-orch",
          upstreamModel: "mock-orch/model",
          contextWindow: 4096,
          quality: 3,
          speed: 3,
          supportsTools: true,
          supportsVision: false,
          reasoning: false,
        },
      ],
    },
    {
      id: "mock-sub",
      name: "Mock Sub",
      kind: "openai",
      baseUrl: mockSub.url,
      keyEnv: "MOCK_SUB_KEY",
      models: [
        {
          id: "mock-sub/model",
          providerId: "mock-sub",
          upstreamModel: "mock-sub/model",
          contextWindow: 4096,
          quality: 2,
          speed: 5,
          supportsTools: false,
          supportsVision: false,
          reasoning: false,
        },
      ],
    },
  ];

  const agentKeys = new KeyStore({ keys: { MOCK_ORCH_KEY: "o", MOCK_SUB_KEY: "s" }, customProviders: [] });
  const agentQuota = new QuotaTracker();
  const agentRouter = new Router(agentProviders, agentQuota, (p) => agentKeys.hasKey(p));
  const agentApi = new InProcessApi({ router: agentRouter, quota: agentQuota, keys: agentKeys, projectRoot: process.cwd(), permissions: new Map() });

  const agentEvents: Array<{ kind: string; task?: string; model?: string; text?: string; output?: string }> = [];
  let agentFinal = "";
  for await (const ev of agentApi.chat({
    messages: [{ role: "user", content: "delegate this task" }],
    agent: true,
  })) {
    if (ev.type === "delta") {
      agentFinal += ev.content;
      agentEvents.push({ kind: "delta", text: ev.content });
    } else if (ev.type === "subagent") {
      agentEvents.push({ kind: ev.status, task: ev.task, model: ev.model, output: ev.output });
    }
  }
  check("orchestrator spawned a subagent", agentEvents.some((e) => e.kind === "start"), JSON.stringify(agentEvents));
  const subStart = agentEvents.find((e) => e.kind === "start");
  check("subagent routed to tool-free model", subStart?.model === "mock-sub/model", String(subStart?.model));
  const subResult = agentEvents.find((e) => e.kind === "result");
  check("subagent result returned", subResult?.output?.includes("reply from mock-sub") ?? false, String(subResult?.output));
  check("orchestrator synthesized final answer", agentFinal.includes("reply from mock-orch"), agentFinal);
  check("orchestrator called twice, subagent once", mockOrch.okCount() === 2 && mockSub.okCount() === 1, `orch=${mockOrch.okCount()} sub=${mockSub.okCount()}`);

  const histEngine: EngineOptions = {
    router: tpmRouter,
    quota: tpmQuota,
    keys: tpmKeys,
    history: new UsageHistory(),
    projectRoot: process.cwd(),
    permissions: new Map(),
  };
  const histApi = new InProcessApi(histEngine);
  let histModel = "";
  for await (const ev of histApi.chat({
    messages: [{ role: "user", content: "usage history check message that is long enough to trigger classification" }],
    classify: true,
  })) {
    if (ev.type === "delta") histModel = ev.model || histModel;
  }
  check("classify fallback still routes (mock returns no JSON)", histModel.length > 0, histModel);
  const hist = await histApi.usage();
  check("usage history records the request", hist.length >= 1 && hist[0].ok === true, JSON.stringify(hist[0]));
  check("usage history has tokens + latency", hist[0]?.totalTokens > 0 && hist[0]?.latencyMs >= 0, JSON.stringify(hist[0]));

  process.env.XDG_DATA_HOME = mkdtempSync(join(tmpdir(), "uhuru-test-"));
  saveJSON("test-session.json", { messages: [{ role: "user", content: "persisted" }], strategy: "quality", orchestrate: true });
  const sessionBack = loadJSON<{ messages: Array<{ role: string; content: string }>; strategy: string; orchestrate: boolean }>("test-session.json");
  check("session persists to disk", sessionBack?.messages.length === 1 && sessionBack.strategy === "quality" && sessionBack.orchestrate === true, JSON.stringify(sessionBack));

  const persistentHistory = new UsageHistory(10, "test-history.json");
  persistentHistory.record({
    ts: Date.now(),
    provider: "mock-a",
    model: "mock-a/model",
    promptTokens: 10,
    completionTokens: 5,
    totalTokens: 15,
    latencyMs: 42,
    reason: "test",
    ok: true,
  });
  persistentHistory.flush();
  const reloadedHistory = new UsageHistory(10, "test-history.json");
  check("usage history persists to disk", reloadedHistory.recent(5).length === 1 && reloadedHistory.recent(5)[0]?.model === "mock-a/model", JSON.stringify(reloadedHistory.recent(5)));

  const root = mkdtempSync(join(tmpdir(), "uhuru-project-"));
  check("resolvePath: inside", resolvePath(root, "notes.txt").inside === true);
  check("resolvePath: nested inside", resolvePath(root, "src/main.ts").inside === true);
  check("resolvePath: outside denied", resolvePath(root, "../outside.txt").inside === false);
  check("resolvePath: absolute outside denied", resolvePath(root, "/etc/hosts").inside === false);

  const mockTool = await createMockProvider({
    name: "mock-tool",
    modelId: "mock-tool/model",
    toolCalls: [{ name: "write_file", arguments: JSON.stringify({ path: "notes.txt", content: "hello from agent" }) }],
  });
  const toolProviders: Provider[] = [
    {
      id: "mock-tool",
      name: "Mock Tool",
      kind: "openai",
      baseUrl: mockTool.url,
      keyEnv: "MOCK_TOOL_KEY",
      models: [
        {
          id: "mock-tool/model",
          providerId: "mock-tool",
          upstreamModel: "mock-tool/model",
          contextWindow: 4096,
          quality: 3,
          speed: 3,
          supportsTools: true,
          supportsVision: false,
          reasoning: false,
        },
      ],
    },
  ];
  const toolKeys = new KeyStore({ keys: { MOCK_TOOL_KEY: "t" }, customProviders: [] });
  const toolQuota = new QuotaTracker();
  const toolRouter = new Router(toolProviders, toolQuota, (p) => toolKeys.hasKey(p));
  const toolPermissions = new Map<string, (allow: boolean) => void>();
  const toolApi = new InProcessApi({
    router: toolRouter,
    quota: toolQuota,
    keys: toolKeys,
    projectRoot: root,
    permissions: toolPermissions,
  });

  const toolEvents: string[] = [];
  for await (const ev of toolApi.chat({
    messages: [{ role: "user", content: "create a file for me" }],
    agent: true,
  })) {
    if (ev.type === "tool") toolEvents.push(`${ev.status}:${ev.tool}`);
  }
  check("agent wrote file inside project", existsSync(join(root, "notes.txt")), "file missing");
  check("file content correct", readFileSync(join(root, "notes.txt"), "utf8") === "hello from agent", "bad content");
  check("tool events surfaced", toolEvents.includes("start:write_file") && toolEvents.includes("result:write_file"), JSON.stringify(toolEvents));

  const mockOutside = await createMockProvider({
    name: "mock-outside",
    modelId: "mock-outside/model",
    toolCalls: [{ name: "write_file", arguments: JSON.stringify({ path: "/etc/uhuru-test-xyz", content: "nope" }) }],
  });
  const outsideProviders: Provider[] = [
    {
      id: "mock-outside",
      name: "Mock Outside",
      kind: "openai",
      baseUrl: mockOutside.url,
      keyEnv: "MOCK_OUTSIDE_KEY",
      models: [
        {
          id: "mock-outside/model",
          providerId: "mock-outside",
          upstreamModel: "mock-outside/model",
          contextWindow: 4096,
          quality: 3,
          speed: 3,
          supportsTools: true,
          supportsVision: false,
          reasoning: false,
        },
      ],
    },
  ];
  const outsideKeys = new KeyStore({ keys: { MOCK_OUTSIDE_KEY: "o" }, customProviders: [] });
  const outsideQuota = new QuotaTracker();
  const outsideRouter = new Router(outsideProviders, outsideQuota, (p) => outsideKeys.hasKey(p));
  const outsidePermissions = new Map<string, (allow: boolean) => void>();
  const outsideApi = new InProcessApi({
    router: outsideRouter,
    quota: outsideQuota,
    keys: outsideKeys,
    projectRoot: root,
    permissions: outsidePermissions,
  });

  let permissionAsked = false;
  let deniedLine = false;
  const outsideGen = outsideApi.chat({
    messages: [{ role: "user", content: "write outside" }],
    agent: true,
  });
  for await (const ev of outsideGen) {
    if (ev.type === "permission") {
      permissionAsked = true;
      await outsideApi.respondPermission(ev.id, false);
    }
    if (ev.type === "tool" && ev.status === "error" && ev.detail.includes("denied")) deniedLine = true;
  }
  check("outside write asks permission", permissionAsked === true, "no permission event");
  check("denied tool reported", deniedLine === true, "no denied line");
  check("no file written outside", !existsSync("/etc/uhuru-test-xyz"), "file exists!");

  const stripped = stripProviderExtensions([
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "write_file", arguments: "{}" },
          thoughtSignature: "El4-sig",
        },
      ],
    },
    { role: "user", content: "plain" },
  ]);
  const strippedCall = stripped[0].tool_calls?.[0];
  check(
    "openai body strips provider extensions from tool_calls",
    strippedCall?.id === "call_1" &&
      strippedCall.type === "function" &&
      strippedCall.function.name === "write_file" &&
      "thoughtSignature" in (strippedCall as unknown as Record<string, unknown>) === false,
    JSON.stringify(strippedCall),
  );
  check("openai body leaves plain messages untouched", stripped[1].content === "plain");

  await mockTool.close();
  await mockOutside.close();
  await mockOrch.close();
  await mockSub.close();
  await mockC.close();
  await mockD.close();
  await mockE.close();
  await mockF.close();
  await mockA.close();
  await mockB.close();

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});