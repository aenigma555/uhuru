import { KeyStore } from "../config/keys.js";
import { QuotaTracker } from "../quota.js";
import { UsageHistory } from "../history.js";
import { Router } from "../router/router.js";
import type { ChatMessage, ChatRequest, ChatTool, ToolCall } from "../types.js";
import { classifyTask, shouldClassify } from "./classifier.js";
import { detectTask } from "../router/strategies.js";
import { estimateTokens } from "./estimate.js";
import { executeTool, permissionNeeded } from "./tools.js";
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
  projectRoot: string;
  permissions: Map<string, (allow: boolean) => void>;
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
      reasoning_content?: string;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string; thoughtSignature?: string };
      }>;
    };
    const text = delta.content ?? delta.reasoning_content;
    if (typeof text === "string" && text.length) {
      yield { type: "delta", content: text };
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
  choices?: Array<{
    message?: {
      content?: string | null;
      reasoning_content?: string;
      tool_calls?: ToolCall[];
    };
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}): Generator<EngineEvent> {
  const message = completion.choices?.[0]?.message;
  const content = message?.content || message?.reasoning_content;
  if (content) yield { type: "delta", content };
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
      const controller = new AbortController();
      const deadline = setTimeout(() => controller.abort(), 90_000);
      const clearDeadline = (): void => clearTimeout(deadline);
      let up: Response;
      console.log(`[uhuru] trying ${decision.model.id} (${decision.reason})`);
      try {
        up =
          provider.kind === "gemini"
            ? await sendGemini(provider, decision.model, effectiveReq, key, controller.signal)
            : await fetchOpenAI(provider, decision.model, effectiveReq, key, controller.signal);
      } catch (err) {
        clearDeadline();
        recordFailure(String(err));
        continue;
      }

      if (!up.ok) {
        const bodyText = await up.text();
        clearDeadline();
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
      try {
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
      } finally {
        clearDeadline();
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

const FILE_TOOLS: ChatTool[] = [
  {
    type: "function",
    function: {
      name: "read_file",
      description:
        "Read a text file from the project folder. Use paths relative to the project root. Returns the file content.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path relative to the project root (e.g. notes.txt or src/main.ts)." },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description:
        "Create or overwrite a text file in the project folder. Use paths relative to the project root. Parent directories are created automatically.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path relative to the project root." },
          content: { type: "string", description: "The full file content to write." },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_dir",
      description:
        "List the contents of a directory in the project folder. Use paths relative to the project root.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Directory path relative to the project root (default '.')." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description:
        "Run a shell command inside the project folder. The working directory is the project root. Be careful: destructive or system-wide commands (sudo, rm -rf /, git push, downloads) require user approval.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "The shell command to execute." },
        },
        required: ["command"],
      },
    },
  },
];

const AGENT_TOOLS: ChatTool[] = [SUBAGENT_TOOL, ...FILE_TOOLS];

const ORCHESTRATOR_SYSTEM =
  "You are an orchestrator for a free-model AI harness. You can work in the user's project folder (project root) using the read_file, write_file, list_dir and run_command tools, and you may delegate independent subtasks to subagents using the spawn_subagent tool.\n\nRules:\n- All file paths are relative to the project root. Prefer relative paths.\n- Use write_file to create or edit files, read_file to inspect them, list_dir to explore, run_command for shell tasks (git status, tests, etc.).\n- Anything outside the project root will require user approval; avoid it unless necessary.\n- Use subagents when a part of the request can be worked on separately or would benefit from another model.\n- After using tools, produce the final answer incorporating the results.\n- For simple requests, answer directly without tools.";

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

export interface PermissionEvent {
  type: "permission";
  id: string;
  tool: string;
  detail: string;
}

export interface ToolEvent {
  type: "tool_event";
  status: "start" | "result" | "error";
  tool: string;
  detail: string;
}

export type OrchestratorEvent = EngineEvent | SubagentEvent | PermissionEvent | ToolEvent;

function waitPermission(engine: EngineOptions, id: string): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      engine.permissions.delete(id);
      resolve(false);
    }, 5 * 60_000);
    engine.permissions.set(id, (allow) => {
      clearTimeout(timer);
      engine.permissions.delete(id);
      resolve(allow);
    });
  });
}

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
  const maxSteps = opts.maxSteps ?? 10;
  const strategy = req.strategy ?? "balanced";
  const messages: ChatMessage[] = [
    { role: "system", content: ORCHESTRATOR_SYSTEM },
    ...req.messages,
  ];

  for (let step = 0; step < maxSteps; step++) {
    const callReq: ChatRequest = {
      ...req,
      messages,
      tools: AGENT_TOOLS,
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
      if (call.function.name === "spawn_subagent") {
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
        continue;
      }

      const toolName = call.function.name;
      let toolArgs: Record<string, unknown> = {};
      try {
        toolArgs = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
      } catch {
        void 0;
      }
      const summary = toolArgs.path ? String(toolArgs.path) : String(toolArgs.command ?? "");
      yield { type: "tool_event", status: "start", tool: toolName, detail: summary };

      const perm = permissionNeeded(toolName, toolArgs, engine.projectRoot);
      if (perm.needed) {
        const id = `perm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const allowPromise = waitPermission(engine, id);
        yield { type: "permission", id, tool: toolName, detail: perm.detail };
        const allow = await allowPromise;
        if (!allow) {
          yield { type: "tool_event", status: "error", tool: toolName, detail: "permission denied by user" };
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: "permission denied by user",
          });
          continue;
        }
      }

      const result = await executeTool(toolName, toolArgs, engine.projectRoot, async () => true);
      yield {
        type: "tool_event",
        status: result.ok ? "result" : "error",
        tool: toolName,
        detail: result.output.slice(0, 300),
      };
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: result.ok ? result.output : `ERROR: ${result.output}`,
      });
    }
  }

  yield {
    type: "error",
    status: 500,
    message: `agent reached its step limit (${maxSteps}) - try splitting the request into smaller tasks`,
  };
}