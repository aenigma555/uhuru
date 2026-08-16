import type { EngineOptions } from "./engine.js";
import { runChat } from "./engine.js";
import type { ChatMessage, ChatRequest } from "../types.js";
import type { Strategy } from "../router/strategies.js";

export interface Classification {
  reasoning: boolean;
  complexity: number;
  strategy: Strategy;
}

const CLASSIFY_SYSTEM =
  'You are a task classifier for an AI routing system. Analyze the user request and reply with ONLY a JSON object, no other text: {"reasoning": boolean (true if the task needs multi-step reasoning, math, proofs, analysis or complex planning), "complexity": number (1-5, 5 = very complex), "strategy": "cheapest" | "balanced" | "quality"}.';

export function shouldClassify(messages: ChatMessage[]): boolean {
  const last = [...messages].reverse().find((m) => m.role === "user");
  if (!last) return false;
  if (typeof last.content === "string") return last.content.length >= 40;
  if (Array.isArray(last.content)) {
    const text = last.content
      .filter((p) => p.type === "text")
      .map((p) => (p.type === "text" ? p.text : ""))
      .join(" ");
    return text.length >= 40;
  }
  return false;
}

function serializeMessages(messages: ChatMessage[]): string {
  const parts: string[] = [];
  for (const msg of messages.slice(-6)) {
    const text =
      typeof msg.content === "string"
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content
              .filter((p) => p.type === "text")
              .map((p) => (p.type === "text" ? p.text : ""))
              .join(" ")
          : "";
    if (text) parts.push(`${msg.role}: ${text.slice(0, 500)}`);
  }
  return parts.join("\n").slice(0, 2500);
}

function parseJsonLoose(text: string): Record<string, unknown> | null {
  let candidate = text.trim();
  const fence = candidate.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) candidate = fence[1].trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function classifyTask(
  engine: EngineOptions,
  messages: ChatMessage[],
): Promise<Classification | null> {
  const req: ChatRequest = {
    messages: [
      { role: "system", content: CLASSIFY_SYSTEM },
      { role: "user", content: serializeMessages(messages) },
    ],
    strategy: "cheapest",
    stream: true,
  };
  let text = "";
  try {
    for await (const ev of runChat(engine, req)) {
      if (ev.type === "delta") text += ev.content;
      else if (ev.type === "error") return null;
    }
  } catch {
    return null;
  }
  const parsed = parseJsonLoose(text);
  if (!parsed) return null;
  const reasoning = Boolean(parsed.reasoning);
  const complexity = Math.min(5, Math.max(1, Number(parsed.complexity) || 1));
  const raw = String(parsed.strategy ?? "");
  const strategy: Strategy = raw === "cheapest" || raw === "balanced" || raw === "quality" ? raw : reasoning || complexity >= 4 ? "quality" : "cheapest";
  return { reasoning, complexity, strategy };
}