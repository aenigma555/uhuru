import { KeyStore } from "../config/keys.js";
import { QuotaTracker } from "../quota.js";
import { UsageHistory } from "../history.js";
import { Router } from "../router/router.js";
import type { ChatMessage, ChatRequest, ChatTool, ToolCall } from "../types.js";
import { classifyTask, shouldClassify } from "./classifier.js";
import { detectTask } from "../router/strategies.js";
import { estimateTokens } from "./estimate.js";
import { UpstreamError } from "../providers/errors.js";
import {
  geminiStreamPayloads,
  geminiToOpenAIComplete,
  sendGemini,
  type GeminiResponse,
  type OpenAIChunk,
} from "../providers/gemini.js";
import { fetchOpenAI } from "../providers/openai.js";
import { parseSSEData } from "../providers/sse.js";

export interface EngineOptions {
  router: Router;
  quota: QuotaTracker;
  keys: KeyStore;
  history?: UsageHistory;
}

export type EngineEvent =
  | { type: "route"; model: string; provider: string; reason: string }
  | { type: "delta"; content: string }
  | { type: "tool_calls"; toolCalls: ToolCall[] }
  | { type: "usage"; promptTokens: number; completionTokens: number; totalTokens: number }
  | { type: "error"; status: number; message: string; details?: unknown };

interface PendingToolCall {
  index: number;
  id: string;
  name: string;
  args: string;
  thoughtSignature?: string;
}

interface ChunkState {
  pending: PendingToolCall[];
}

function* chunkToEvents(chunk: OpenAIChunk, state: ChunkState): Generator<EngineEvent> {
  const choice = chunk.choices?.[0];
  if (choice) {
    const delta = (choice.delta ?? {}) as {
      content?: string;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string; thoughtSignature?: string };
      }>;
    };
    if (typeof delta.content === "string" && delta.content.length) {
      yield { type: "delta", content: delta.content };
    }
    if (delta.tool_calls) {
      for (const tc of delta.tool_calls) {
        const index = tc.index ?? 0;
        let pending = state.pending.find((p) => p.index === index);
        if (!pending) {
          pending = { index, id: tc.id ?? `call_${index}`, name: "", args: "" };
          state.pending.push(pending);
        }
        if (tc.id) pending.id = tc.id;
        if (tc.function?.name) pending.name = tc.function.name;
        if (tc.function?.arguments) pending.args += tc.function.arguments;
        if (tc.function?.thoughtSignature) pending.thoughtSignature = tc.function.thoughtSignature;
      }
    }
    if (choice.finish_reason === "tool_calls" && state.pending.length) {
      yield {
        type: "tool_calls",
        toolCalls: state.pending.map((p) => ({
          id: p.id,
          type: "function",
          function: { name: p.name, arguments: p.args },
          ...(p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {}),
        })),
      };
      state.pending = [];
    }
  }
  if (chunk.usage) {
    yield {
      type: "usage",
      promptTokens: chunk.usage.prompt_tokens ?? 0,
      completionTokens: chunk.usage.completion_tokens ?? 0,
      totalTokens: chunk.usage.total_tokens ?? 0,
    };
  }
}

function* completionToEvents(completion: {
  choices?: Array<{ message?: { content?: string | null; tool_calls?: ToolCall[] } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}): Generator<EngineEvent> {
  const message = completion.choices?.[0]?.message;
  if (message?.content) yield { type: "delta", content: message.content };
  if (message?.tool_calls?.length) {
    yield { type: "tool_calls", toolCalls: message.tool_calls };
  }
  if (completion.usage) {
    yield {
      type: "usage",
      promptTokens: completion.usage.prompt_tokens ?? 0,
      completionTokens: completion.usage.completion_tokens ?? 0,
      totalTokens: completion.usage.total_tokens ?? 0,
    };
  }
}

async function* emitUpstream(
  req: ChatRequest,
  provider: { id: string; kind: "openai" | "gemini" },
  modelId: string,
  up: Response,
): AsyncGenerator<EngineEvent> {
  if (provider.kind === "gemini") {
    if (req.stream) {
      const state: ChunkState = { pending: [] };
      for await (const chunk of geminiStreamPayloads(up, modelId)) {
        yield* chunkToEvents(chunk, state);
      }
      if (state.pending.length) {
        yield {
          type: "tool_calls",
          toolCalls: state.pending.map((p) => ({
            id: p.id,
            type: "function",
            function: { name: p.name, arguments: p.args },
            ...(p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {}),
          })),
        };
      }
    } else {
      const text = await up.text();
      const parsed = JSON.parse(text) as GeminiResponse;
      const completion = geminiToOpenAIComplete(parsed, modelId, `chatcmpl-${crypto.randomUUID()}`);
      yield* completionToEvents(completion);
    }
    return;
  }

  if (req.stream) {
    const state: ChunkState = { pending: [] };
    for await (const payload of parseSSEData(up)) {
      let chunk: OpenAIChunk;
      try {
        chunk = JSON.parse(payload) as OpenAIChunk;
      } catch {
        continue;
      }
      yield* chunkToEvents(chunk, state);
    }
    if (state.pending.length) {
      yield {
        type: "tool_calls",
        toolCalls: state.pending.map((p) => ({
          id: p.id,
          type: "function",
          function: { name: p.name, arguments: p.args },
          ...(p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {}),
        })),
      };
    }
  } else {
    const text = await up.text();
    const completion = JSON.parse(text) as {
      choices?: Array<{ message?: { content?: string | null; tool_calls?: ToolCall[] } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };
    yield* completionToEvents(completion);
  }
}

export async function* runChat(
  engine: EngineOptions,
  req: ChatRequest,
): AsyncGenerator<EngineEvent> {
  const { router, quota, keys } = engine;
  const start = Date.now();

  let effectiveReq = req;
  const wantsClassify =
    req.classify === true &&
    !req.hints &&
    !req.model &&
    (req.strategy === undefined || req.strategy === "auto") &&
    shouldClassify(req.messages);
  if (wantsClassify) {
    const classification = await classifyTask(engine, req.messages);
    if (classification) {
      const hints = detectTask(req.messages);
      hints.reasoning = hints.reasoning || classification.reasoning;
      hints.complexity = classification.complexity;
      effectiveReq = { ...req, strategy: classification.strategy, hints };
      console.log(
        `[uhuru] classified: strategy=${classification.strategy} reasoning=${classification.reasoning} complexity=${classification.complexity}`,
      );
    }
  }

  const chain = router.chain(effectiveReq);
  if (chain.length === 0) {
    yield {
      type: "error",
      status: 503,
      message: "no providers configured - add API keys to keys.json or .env",
    };
    return;
  }

  const errors: Array<{ provider: string; status: number; message: string }> = [];
  const incomingTokens = estimateTokens(effectiveReq.messages);
  for (const decision of chain) {
    const provider = decision.provider;
    const key = keys.providerKey(provider);
    if (!key) continue;
    if (!quota.canUse(provider.id, decision.model.freeRpm, decision.model.freeTpm, incomingTokens)) {
      continue;
    }

    const recordFailure = (message: string): void => {
      engine.history?.record({
        ts: Date.now(),
        provider: provider.id,
        model: decision.model.id,
        promptTokens: incomingTokens,
        completionTokens: 0,
        totalTokens: incomingTokens,
        latencyMs: Date.now() - start,
        reason: decision.reason,
        ok: false,
      });
      quota.recordFailure(provider.id);
      errors.push({ provider: provider.id, status: 0, message });
      console.warn(`[uhuru] failover from ${decision.model.id}: ${message}`);
    };

    try {
      let up: Response;
      try {
        up =
          provider.kind === "gemini"
            ? await sendGemini(provider, decision.model, effectiveReq, key)
            : await fetchOpenAI(provider, decision.model, effectiveReq, key);
      } catch (err) {
        recordFailure(String(err));
        continue;
      }

      if (!up.ok) {
        const bodyText = await up.text();
        const err = new UpstreamError(up.status, bodyText, provider.id);
        if (!err.retryable) {
          engine.history?.record({
            ts: Date.now(),
            provider: provider.id,
            model: decision.model.id,
            promptTokens: incomingTokens,
            completionTokens: 0,
            totalTokens: incomingTokens,
            latencyMs: Date.now() - start,
            reason: decision.reason,
            ok: false,
          });
          yield { type: "error", status: err.status, message: err.message, details: { provider: provider.id } };
          return;
        }
        quota.recordFailure(provider.id);
        errors.push({ provider: provider.id, status: err.status, message: err.body.slice(0, 200) });
        console.warn(`[uhuru] failover from ${decision.model.id}: ${err.message}`);
        continue;
      }

      yield {
        type: "route",
        model: decision.model.id,
        provider: provider.id,
        reason: decision.reason,
      };

      let usage: { promptTokens: number; completionTokens: number; totalTokens: number } | undefined;
      for await (const ev of emitUpstream(effectiveReq, provider, decision.model.id, up)) {
        if (ev.type === "usage") {
          usage = {
            promptTokens: ev.promptTokens,
            completionTokens: ev.completionTokens,
            totalTokens: ev.totalTokens,
          };
        }
        yield ev;
      }
      quota.recordSuccess(provider.id);
      quota.recordUsage(provider.id, usage?.totalTokens ?? incomingTokens);
      engine.history?.record({
        ts: Date.now(),
        provider: provider.id,
        model: decision.model.id,
        promptTokens: usage?.promptTokens ?? incomingTokens,
        completionTokens: usage?.completionTokens ?? 0,
        totalTokens: usage?.totalTokens ?? incomingTokens,
        latencyMs: Date.now() - start,
        reason: decision.reason,
        ok: true,
      });
      return;
    } catch (err) {
      recordFailure(String(err));
    }
  }

  yield {
    type: "error",
    status: 503,
    message: "all providers failed or rate-limited",
    details: errors,
  };
}

const SUBAGENT_TOOL: ChatTool = {
  type: "function",
  function: {
    name: "spawn_subagent",
    description:
      "Delegate a focused, self-contained subtask to a subagent that runs on the best available free model. Use this when part of the user's request can be worked on independently or would benefit from a specialized model. You will receive the subagent's full output as the tool result.",
    parameters: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description: "The precise, self-contained instruction for the subagent.",
        },
        context: {
          type: "string",
          description: "Any context the subagent needs to complete the task. Optional.",
        },
      },
      required: ["task"],
    },
  },
};

const ORCHESTRATOR_SYSTEM =
  "You are an orchestrator for a free-model AI harness. You may delegate independent subtasks to subagents using the spawn_subagent tool. Use subagents when the request has parts that can be worked on separately, or when a part would be handled better by another model. When you use spawn_subagent, the subagent's output is returned as a tool result; then produce the final answer incorporating all results. For simple requests, answer directly without spawning subagents.";

const SUBAGENT_SYSTEM =
  "You are a focused subagent. Complete exactly the task given to you. Be concise but thorough. Do not ask questions.";

export interface SubagentEvent {
  type: "subagent";
  status: "start" | "result" | "error";
  task: string;
  model: string;
  output?: string;
  error?: string;
}

export type OrchestratorEvent = EngineEvent | SubagentEvent;

async function collectText(
  engine: EngineOptions,
  req: ChatRequest,
): Promise<{ output: string; model: string }> {
  let output = "";
  let model = "";
  for await (const ev of runChat(engine, req)) {
    if (ev.type === "route") model = ev.model;
    else if (ev.type === "delta") output += ev.content;
    else if (ev.type === "error") throw new Error(ev.message);
  }
  return { output: output.trim(), model };
}

export interface AgentOptions {
  maxSteps?: number;
}

export async function* runAgent(
  engine: EngineOptions,
  req: ChatRequest,
  opts: AgentOptions = {},
): AsyncGenerator<OrchestratorEvent> {
  const { router } = engine;
  const maxSteps = opts.maxSteps ?? 5;
  const strategy = req.strategy ?? "balanced";
  const messages: ChatMessage[] = [
    { role: "system", content: ORCHESTRATOR_SYSTEM },
    ...req.messages,
  ];

  for (let step = 0; step < maxSteps; step++) {
    const callReq: ChatRequest = {
      ...req,
      messages,
      tools: [SUBAGENT_TOOL],
      stream: true,
      strategy,
      requireTools: true,
    };
    const calls: ToolCall[] = [];
    let sawTool = false;

    for await (const ev of runChat(engine, callReq)) {
      if (ev.type === "tool_calls") {
        sawTool = true;
        calls.push(...ev.toolCalls);
        yield ev;
        continue;
      }
      yield ev;
    }

    if (!sawTool) return;

    messages.push({ role: "assistant", content: null, tool_calls: calls });
    for (const call of calls) {
      if (call.function.name !== "spawn_subagent") {
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: "unknown tool",
        });
        continue;
      }
      let args: { task?: string; context?: string } = {};
      try {
        args = JSON.parse(call.function.arguments || "{}");
      } catch {
        void 0;
      }
      const task = args.task ?? "(no task)";
      const subtask: ChatRequest = {
        messages: [
          { role: "system", content: SUBAGENT_SYSTEM },
          { role: "user", content: args.context ? `${args.context}\n\n${task}` : task },
        ],
        strategy: "auto",
        stream: true,
      };
      const planned = router.pick(subtask);
      yield { type: "subagent", status: "start", task, model: planned?.model.id ?? "unknown" };
      try {
        const { output, model } = await collectText(engine, subtask);
        yield { type: "subagent", status: "result", task, model, output };
        messages.push({ role: "tool", tool_call_id: call.id, content: output || "(empty)" });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        yield { type: "subagent", status: "error", task, model: "", error: msg };
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: `ERROR: ${msg}`,
        });
      }
    }
  }

  yield {
    type: "error",
    status: 500,
    message: `orchestrator exceeded ${maxSteps} steps`,
  };
}