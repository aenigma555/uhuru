import type { ChatMessage, ChatRequest, ModelEntry, Provider } from "../types.js";

export function stripProviderExtensions(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((m) => {
    if (!m.tool_calls?.length) return m;
    return {
      ...m,
      tool_calls: m.tool_calls.map((tc) => ({
        id: tc.id,
        type: tc.type,
        function: { name: tc.function.name, arguments: tc.function.arguments },
      })),
    };
  });
}

export function buildUpstreamBody(req: ChatRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: "",
    messages: stripProviderExtensions(req.messages),
    stream: req.stream ?? false,
  };
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.top_p !== undefined) body.top_p = req.top_p;
  if (req.max_tokens !== undefined) body.max_tokens = req.max_tokens;
  if (req.max_completion_tokens !== undefined) {
    body.max_tokens = req.max_completion_tokens;
  }
  if (req.tools !== undefined) body.tools = req.tools;
  return body;
}

export function fetchOpenAI(
  provider: Provider,
  model: ModelEntry,
  req: ChatRequest,
  key: string,
  signal?: AbortSignal,
): Promise<Response> {
  const body = buildUpstreamBody(req);
  body.model = model.upstreamModel;
  return fetch(`${provider.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${key}`,
      accept: "text/event-stream",
    },
    body: JSON.stringify(body),
    signal: signal ?? AbortSignal.timeout(60_000),
  });
}
