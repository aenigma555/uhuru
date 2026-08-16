import type { ChatMessage, ModelEntry, TaskHints } from "../types.js";

export type Strategy = "auto" | "cheapest" | "balanced" | "quality";

export const STRATEGIES: Strategy[] = ["auto", "cheapest", "balanced", "quality"];

export function isStrategy(s: string | undefined): s is Strategy {
  return STRATEGIES.includes(s as Strategy);
}

const REASONING_KEYWORDS = [
  "explain why",
  "reason",
  "prove",
  "proof",
  "algorithm",
  "complex",
  "analyze",
  "debug",
  "refactor",
  "architecture",
  "plan",
  "design",
  "optimize",
  "solve",
  "why does",
  "how does",
  "math",
  "logic",
];

const CODING_KEYWORDS = [
  "code",
  "function",
  "api",
  "bug",
  "fix",
  "test",
  "refactor",
  "implement",
  "program",
  "script",
  "regex",
  "sql",
  "json",
  "python",
  "javascript",
  "typescript",
  "java",
  "rust",
  "go",
  "c++",
  "html",
  "css",
  "database",
  "server",
  "frontend",
  "backend",
  "git",
  "compile",
  "syntax",
  "error",
  "exception",
  "stack",
  "function call",
  "write a",
  "build a",
  "create a function",
  "data structure",
  "async",
  "types",
  "import",
  "export",
  "npm",
  "docker",
];

const LONG_CONTEXT_CHARS = 8000;
const LONG_MESSAGES = 15;

export function detectTask(messages: ChatMessage[]): TaskHints {
  let hasImages = false;
  let reasoning = false;
  let coding = false;
  let lastUserLength = 0;
  const totalLen: number[] = [];

  for (const msg of messages) {
    if (msg.role !== "user") continue;
    const parts = Array.isArray(msg.content) ? msg.content : [];
    for (const part of parts) {
      if (part.type === "image_url") hasImages = true;
    }
    const text = typeof msg.content === "string" ? msg.content : parts.filter((p) => p.type === "text").map((p) => p.text).join(" ");
    totalLen.push(text.length);
    const lower = text.toLowerCase();
    if (REASONING_KEYWORDS.some((kw) => lower.includes(kw))) reasoning = true;
    if (CODING_KEYWORDS.some((kw) => lower.includes(kw))) coding = true;
  }

  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  if (lastUser) {
    const parts = Array.isArray(lastUser.content) ? lastUser.content : [];
    lastUserLength =
      typeof lastUser.content === "string"
        ? lastUser.content.length
        : parts.filter((p) => p.type === "text").map((p) => p.text).join(" ").length;
  }

  const totalChars = totalLen.reduce((a, b) => a + b, 0);
  return {
    hasImages,
    coding,
    reasoning,
    long: totalChars > LONG_CONTEXT_CHARS || messages.length > LONG_MESSAGES,
    lastUserLength,
    messageCount: messages.length,
  };
}

export function scoreModel(
  model: ModelEntry,
  hints: TaskHints,
  strategy: Strategy,
  quotaRatio: number,
): number {
  let score: number;
  const codeBonus = model.tags?.includes("coding") ? 6 : -2;
  const reasonBonus = model.reasoning ? 8 : 0;
  switch (strategy) {
    case "cheapest":
      score = model.speed * 8 + model.quality * 2;
      break;
    case "quality":
      score = model.quality * 10 + model.speed * 2;
      break;
    case "balanced":
      score = model.quality * 6 + model.speed * 5;
      break;
    case "auto":
    default:
      if (hints.hasImages && !model.supportsVision) {
        score = -1000;
      } else if (hints.reasoning) {
        score = model.quality * 9 + reasonBonus + (hints.coding ? codeBonus : 0) + model.speed;
      } else if (hints.coding) {
        score = model.quality * 8 + codeBonus + model.speed * 2;
      } else if (hints.long) {
        const ctxFit = Math.min(1, model.contextWindow / (hints.lastUserLength * 8 || 1));
        score = model.quality * 5 + model.speed * 2 + ctxFit * 6;
      } else {
        score = model.speed * 5 + model.quality * 5;
      }
      break;
  }
  return score + quotaRatio * 0.6;
}
