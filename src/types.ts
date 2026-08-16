export type Role = "system" | "user" | "assistant" | "tool";

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  thoughtSignature?: string;
}

export interface ChatMessage {
  role: Role;
  content: string | ContentPart[] | null;
  name?: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface ChatTool {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

export interface TaskHints {
  hasImages: boolean;
  coding: boolean;
  reasoning: boolean;
  long: boolean;
  lastUserLength: number;
  messageCount: number;
  complexity?: number;
}

export interface ChatRequest {
  model?: string;
  strategy?: string;
  stream?: boolean;
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  max_completion_tokens?: number;
  messages: ChatMessage[];
  tools?: ChatTool[];
  requireTools?: boolean;
  classify?: boolean;
  hints?: TaskHints;
}

export interface ModelEntry {
  id: string;
  providerId: string;
  upstreamModel: string;
  contextWindow: number;
  quality: number;
  speed: number;
  supportsTools: boolean;
  supportsVision: boolean;
  reasoning: boolean;
  tags?: string[];
  freeRpm?: number;
  freeTpm?: number;
}

export type ProviderKind = "openai" | "gemini";

export interface Provider {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  keyEnv: string;
  models: ModelEntry[];
}
