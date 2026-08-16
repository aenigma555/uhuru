import type { EngineOptions } from "../core/engine.js";
import { runAgent, runChat } from "../core/engine.js";
import type { ChatRequest, ModelEntry } from "../types.js";

export interface ModelInfo {
  id: string;
  owned_by: string;
  context_window: number;
  quality: number;
  speed: number;
  supports_tools: boolean;
  supports_vision: boolean;
  reasoning: boolean;
}

export interface ProviderInfo {
  id: string;
  name: string;
  kind: string;
  models: string[];
}

export interface QuotaInfo {
  provider: string;
  requestsInWindow: number;
  rpmLimit: number | undefined;
  tokensInWindow: number;
  tpmLimit: number | undefined;
  cooldownMs: number;
  failures: number;
  blocked: boolean;
  reason: "none" | "cooldown" | "rpm" | "tpm";
}

export interface UsageInfo {
  ts: number;
  provider: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  latencyMs: number;
  reason: string;
  ok: boolean;
}

export interface StreamEvent {
  delta: string;
  model: string;
}

export type ChatEvent =
  | { type: "delta"; content: string; model: string }
  | {
      type: "subagent";
      status: "start" | "result" | "error";
      task: string;
      model: string;
      output?: string;
      error?: string;
    };

export interface ChatOptions {
  messages: Array<{ role: string; content: string }>;
  model?: string;
  strategy?: string;
  agent?: boolean;
  classify?: boolean;
}

export interface HarnessApi {
  models(): Promise<ModelInfo[]>;
  providers(): Promise<ProviderInfo[]>;
  quota(): Promise<QuotaInfo[]>;
  usage(): Promise<UsageInfo[]>;
  chat(opts: ChatOptions): AsyncGenerator<ChatEvent>;
}

export class InProcessApi implements HarnessApi {
  constructor(private engine: EngineOptions) {}

  models(): Promise<ModelInfo[]> {
    return Promise.resolve(
      this.engine.router.allModels().map((m) => ({
        id: m.id,
        owned_by: m.providerId,
        context_window: m.contextWindow,
        quality: m.quality,
        speed: m.speed,
        supports_tools: m.supportsTools,
        supports_vision: m.supportsVision,
        reasoning: m.reasoning,
      })),
    );
  }

  providers(): Promise<ProviderInfo[]> {
    return Promise.resolve(
      this.engine.router.configuredProviders().map((p) => ({
        id: p.id,
        name: p.name,
        kind: p.kind,
        models: p.models.map((m: ModelEntry) => m.id),
      })),
    );
  }

  quota(): Promise<QuotaInfo[]> {
    const { router, quota } = this.engine;
    return Promise.resolve(
      router.configuredProviders().map((p) => {
        const rpm = p.models.some((m) => m.freeRpm !== undefined)
          ? Math.max(...p.models.map((m) => m.freeRpm ?? 0))
          : undefined;
        const tpm = p.models.some((m) => m.freeTpm !== undefined)
          ? Math.max(...p.models.map((m) => m.freeTpm ?? 0))
          : undefined;
        return { ...quota.status(p.id, rpm, tpm), provider: p.id, models: p.models.length };
      }),
    );
  }

  usage(): Promise<UsageInfo[]> {
    return Promise.resolve(this.engine.history?.recent(20) ?? []);
  }

  async *chat(opts: ChatOptions): AsyncGenerator<ChatEvent> {
    const req: ChatRequest = {
      messages: opts.messages.map((m) => ({
        role: m.role as ChatRequest["messages"][number]["role"],
        content: m.content,
      })),
      model: opts.model,
      strategy: opts.strategy,
      stream: true,
      requireTools: opts.agent ? true : undefined,
      classify: opts.classify ?? !opts.agent,
    };
    if (opts.agent) {
      let model = "";
      for await (const ev of runAgent(this.engine, req)) {
        if (ev.type === "route") model = ev.model;
        else if (ev.type === "delta") yield { type: "delta", content: ev.content, model };
        else if (ev.type === "subagent") {
          yield {
            type: "subagent",
            status: ev.status,
            task: ev.task,
            model: ev.model,
            output: ev.output,
            error: ev.error,
          };
        } else if (ev.type === "error") throw new Error(ev.message);
      }
      return;
    }
    let model = "";
    for await (const ev of runChat(this.engine, req)) {
      if (ev.type === "route") model = ev.model;
      else if (ev.type === "delta") yield { type: "delta", content: ev.content, model };
      else if (ev.type === "error") throw new Error(ev.message);
    }
  }
}