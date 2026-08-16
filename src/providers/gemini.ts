import type { ChatMessage, ChatRequest, ModelEntry, Provider } from "../types.js";

interface GeminiPart {
  text?: string;
  inlineData?: { mimeType: string; data: string };
  functionCall?: {
    name: string;
    args: Record<string, unknown>;
    id?: string;
  };
  functionResponse?: { name: string; response: Record<string, unknown> };
  thoughtSignature?: string;
}

interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

interface GeminiUsage {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  totalTokenCount?: number;
}

interface GeminiStreamChunk {
  candidates?: Array<{
    content?: { parts?: GeminiPart[] };
    finishReason?: string;
  }>;
  usageMetadata?: GeminiUsage;
}

export interface GeminiResponse {
  candidates?: Array<{ content?: { parts?: GeminiPart[] }; finishReason?: string }>;
  usageMetadata?: GeminiUsage;
}

function mapFinish(reason: string | undefined): string | null {
  switch (reason) {
    case "STOP":
      return "stop";
    case "MAX_TOKENS":
      return "length";
    case "TOOL_CALLS":
      return "tool_calls";
    case "SAFETY":
    case "RECITATION":
      return "content_filter";
    default:
      return null;
  }
}

function contentToText(msg: ChatMessage): string {
  if (msg.content === null) return "";
  if (typeof msg.content === "string") return msg.content;
  return msg.content
    .filter((p) => p.type === "text")
    .map((p) => (p.type === "text" ? p.text : ""))
    .join(" ");
}

async function partFromContent(
  part: { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } },
): Promise<GeminiPart> {
  if (part.type === "text") return { text: part.text };
  const url = part.image_url.url;
  if (url.startsWith("data:")) {
    const comma = url.indexOf(",");
    const mime = url.slice(5, url.indexOf(";"));
    return { inlineData: { mimeType: mime || "image/png", data: url.slice(comma + 1) } };
  }
  const res = await fetch(url);
  const buf = Buffer.from(await res.arrayBuffer());
  const mime = res.headers.get("content-type") ?? "image/png";
  return { inlineData: { mimeType: mime, data: buf.toString("base64") } };
}

async function toGeminiRequest(
  req: ChatRequest,
): Promise<{ contents: GeminiContent[]; system: string | null; tools?: { functionDeclarations: unknown[] }[]; generationConfig: Record<string, unknown> }> {
  const system: string[] = [];
  const contents: GeminiContent[] = [];
  const fnNames = new Map<string, string>();

  for (const msg of req.messages) {
    if (msg.role === "system") {
      const text = contentToText(msg);
      if (text) system.push(text);
      continue;
    }
    if (msg.role === "tool") {
      const name = fnNames.get(msg.tool_call_id ?? "");
      if (!name) continue;
      let response: Record<string, unknown> = { output: contentToText(msg) };
      if (typeof msg.content === "string") {
        try {
          const parsed = JSON.parse(msg.content);
          if (parsed && typeof parsed === "object") response = parsed;
        } catch {
          void 0;
        }
      }
      contents.push({ role: "user", parts: [{ functionResponse: { name, response } }] });
      continue;
    }

    const parts: GeminiPart[] = [];
    if (msg.tool_calls?.length) {
      for (const tc of msg.tool_calls) {
        fnNames.set(tc.id, tc.function.name);
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(tc.function.arguments);
        } catch {
          void 0;
        }
        parts.push({
          functionCall: { name: tc.function.name, args },
          ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
        });
      }
    }
    if (msg.content) {
      if (typeof msg.content === "string") {
        if (msg.content.trim()) parts.push({ text: msg.content });
      } else {
        for (const part of msg.content) {
          parts.push(await partFromContent(part));
        }
      }
    }
    if (parts.length === 0) parts.push({ text: " " });
    contents.push({ role: msg.role === "assistant" ? "model" : "user", parts });
  }

  const generationConfig: Record<string, unknown> = {};
  if (req.temperature !== undefined) generationConfig.temperature = req.temperature;
  if (req.top_p !== undefined) generationConfig.topP = req.top_p;
  const maxOut =
    req.max_completion_tokens ?? req.max_tokens;
  if (maxOut !== undefined) generationConfig.maxOutputTokens = maxOut;

  const tools =
    req.tools?.length
      ? [{ functionDeclarations: req.tools.map((t) => t.function) }]
      : undefined;

  return {
    contents,
    system: system.length ? system.join("\n\n") : null,
    tools,
    generationConfig,
  };
}

export async function sendGemini(
  provider: Provider,
  model: ModelEntry,
  req: ChatRequest,
  key: string,
  signal?: AbortSignal,
): Promise<Response> {
  const { contents, system, tools, generationConfig } = await toGeminiRequest(req);
  const stream = req.stream ?? false;
  const method = stream ? "streamGenerateContent?alt=sse" : "generateContent";
  const url = `${provider.baseUrl}/models/${encodeURIComponent(model.upstreamModel)}:${method}`;
  const body: Record<string, unknown> = { contents, generationConfig };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  if (tools) body.tools = tools;
  return fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-goog-api-key": key,
    },
    body: JSON.stringify(body),
    signal: signal ?? AbortSignal.timeout(60_000),
  });
}

export function geminiToOpenAIComplete(
  g: GeminiResponse,
  modelId: string,
  id: string,
): Record<string, unknown> {
  const text: string[] = [];
  const toolCalls: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }> = [];
  const cand = g.candidates?.[0];
  for (const part of cand?.content?.parts ?? []) {
    if (part.text) text.push(part.text);
    if (part.functionCall) {
      toolCalls.push({
        id: part.functionCall.id ?? `call_${toolCalls.length + 1}`,
        type: "function",
        function: {
          name: part.functionCall.name,
          arguments: JSON.stringify(part.functionCall.args ?? {}),
        },
        ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
      });
    }
  }
  const created = Math.floor(Date.now() / 1000);
  return {
    id,
    object: "chat.completion",
    created,
    model: modelId,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: text.join("") || null,
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: mapFinish(cand?.finishReason),
      },
    ],
    usage: g.usageMetadata
      ? {
          prompt_tokens: g.usageMetadata.promptTokenCount ?? 0,
          completion_tokens: g.usageMetadata.candidatesTokenCount ?? 0,
          total_tokens: g.usageMetadata.totalTokenCount ?? 0,
        }
      : undefined,
  };
}

export interface OpenAIChunk {
  id: string;
  object: string;
  created: number;
  model: string;
  choices: Array<{
    index: number;
    delta: Record<string, unknown>;
    finish_reason: string | null;
  }>;
  usage?: Record<string, number>;
}

function toOpenAIChunks(
  g: GeminiStreamChunk,
  modelId: string,
  id: string,
  created: number,
): OpenAIChunk[] {
  const chunks: OpenAIChunk[] = [];
  const cand = g.candidates?.[0];
  if (!cand) return chunks;
  const parts = cand.content?.parts ?? [];
  let toolIndex = 0;
  for (const part of parts) {
    if (part.text) {
      chunks.push({
        id,
        object: "chat.completion.chunk",
        created,
        model: modelId,
        choices: [{ index: 0, delta: { content: part.text }, finish_reason: null }],
      });
    }
    if (part.functionCall) {
      chunks.push({
        id,
        object: "chat.completion.chunk",
        created,
        model: modelId,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: toolIndex,
                  id: part.functionCall.id ?? `call_${toolIndex + 1}`,
                  type: "function",
                  function: {
                    name: part.functionCall.name,
                    arguments: JSON.stringify(part.functionCall.args ?? {}),
                    ...(part.thoughtSignature
                      ? { thoughtSignature: part.thoughtSignature }
                      : {}),
                  },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      });
      toolIndex++;
    }
  }
  if (chunks.length && cand.finishReason) {
    chunks[chunks.length - 1].choices[0].finish_reason = mapFinish(cand.finishReason);
  }
  return chunks;
}

function processSSEPayload(payload: string): GeminiStreamChunk | null {
  try {
    return JSON.parse(payload) as GeminiStreamChunk;
  } catch {
    return null;
  }
}

export async function* geminiStreamPayloads(
  up: Response,
  modelId: string,
): AsyncGenerator<OpenAIChunk> {
  const id = `chatcmpl-${crypto.randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  let usage: GeminiUsage | null = null;
  let buffer = "";
  const reader = up.body!.getReader();
  const decoder = new TextDecoder();

  const flushEvent = function* (event: string): Generator<OpenAIChunk> {
    for (const line of event.split("\n")) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload) continue;
      const g = processSSEPayload(payload);
      if (!g) continue;
      if (g.usageMetadata) usage = g.usageMetadata;
      yield* toOpenAIChunks(g, modelId, id, created);
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let sep: number;
    while ((sep = buffer.indexOf("\n\n")) !== -1) {
      const event = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      yield* flushEvent(event);
    }
  }
  if (buffer.trim()) yield* flushEvent(buffer);

  if (usage) {
    const u = usage as GeminiUsage;
    yield {
      id,
      object: "chat.completion.chunk",
      created,
      model: modelId,
      choices: [],
      usage: {
        prompt_tokens: u.promptTokenCount ?? 0,
        completion_tokens: u.candidatesTokenCount ?? 0,
        total_tokens: u.totalTokenCount ?? 0,
      },
    };
  }
}
