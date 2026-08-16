import type { ChatRequest, ModelEntry, Provider } from "../types.js";

export function buildUpstreamBody(req: ChatRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: "",
    messages: req.messages,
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
  });
}
