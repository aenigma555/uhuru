import React, { useState } from "react";
import { Box, Text, useApp, useInput, useStdout } from "ink";
import type { SessionState } from "../session.js";
import type { HarnessApi, ModelInfo, QuotaInfo, UsageInfo } from "./client.js";
import { Markdown } from "./markdown.js";

interface DisplayMessage {
  role: string;
  content: string;
  model?: string;
  ts?: number;
}

interface StreamItem {
  kind: "text" | "agent";
  text: string;
  model?: string;
}

const PROVIDER_COLORS: Record<string, string> = {
  gemini: "blue",
  groq: "magenta",
  mistral: "red",
  openrouter: "cyan",
  cerebras: "yellow",
};

function providerOf(modelId: string): string {
  return modelId.split("/")[0] ?? "unknown";
}

function providerColor(modelId: string): string {
  return PROVIDER_COLORS[providerOf(modelId)] ?? "gray";
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(0)}k`;
  return String(n);
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

function formatTime(ts: number): string {
  return new Date(ts).toTimeString().slice(0, 8);
}

function formatClock(ts: number | undefined): string {
  return ts ? new Date(ts).toTimeString().slice(0, 5) : "";
}

function bar(fill: number, width = 10): string {
  const filled = Math.round(Math.min(1, Math.max(0, fill)) * width);
  return "█".repeat(filled) + "░".repeat(width - filled);
}

const COMMANDS: Array<{ name: string; desc: string }> = [
  { name: "/help", desc: "show this help" },
  { name: "/models", desc: "list available models" },
  { name: "/model <id>", desc: "pin a model (e.g. /model gemini/gemini-3.7-flash)" },
  { name: "/model auto", desc: "unpin, let the router decide" },
  { name: "/strategy <s>", desc: "auto | cheapest | balanced | quality" },
  { name: "/quota", desc: "toggle provider quota panel" },
  { name: "/usage", desc: "toggle request usage history" },
  { name: "/providers", desc: "list configured providers" },
  { name: "/agent", desc: "toggle subagent orchestration (Shift+Tab)" },
  { name: "/clear", desc: "clear the conversation" },
  { name: "/exit", desc: "quit (also Ctrl+C)" },
];

const HELP = COMMANDS.map((c) => `${c.name.padEnd(20)}${c.desc}`);

function commandMatches(input: string): Array<{ name: string; desc: string }> {
  if (!input.startsWith("/") || input.endsWith(" ")) return [];
  const typed = input.slice(1).toLowerCase();
  if (!typed) return COMMANDS;
  return COMMANDS.filter((c) => c.name.slice(1).toLowerCase().startsWith(typed));
}

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export interface HarnessAppProps {
  api: HarnessApi;
  initialMessages?: Array<{ role: string; content: string; model?: string }>;
  initialStrategy?: string;
  initialPinned?: string;
  initialOrchestrate?: boolean;
  onSessionChange?: (s: SessionState) => void;
}

export function HarnessApp(props: HarnessAppProps): React.ReactElement {
  const { api } = props;
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [messages, setMessages] = useState<DisplayMessage[]>(props.initialMessages ?? []);
  const [streamItems, setStreamItems] = useState<StreamItem[]>([]);
  const [input, setInput] = useState("");
  const [strategy, setStrategy] = useState(props.initialStrategy ?? "auto");
  const [pinned, setPinned] = useState<string | undefined>(props.initialPinned);
  const [orchestrate, setOrchestrate] = useState(props.initialOrchestrate ?? false);
  const [showQuota, setShowQuota] = useState(false);
  const [showModels, setShowModels] = useState(false);
  const [showUsage, setShowUsage] = useState(false);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [quota, setQuota] = useState<QuotaInfo[]>([]);
  const [usage, setUsage] = useState<UsageInfo[]>([]);
  const [providers, setProviders] = useState<Array<{ id: string; models: string[] }>>([]);
  const [spinnerIdx, setSpinnerIdx] = useState(0);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  React.useEffect(() => {
    api
      .providers()
      .then((p) => setProviders(p))
      .catch(() => void 0);
  }, [api]);

  React.useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => setSpinnerIdx((i) => (i + 1) % SPINNER.length), 80);
    return () => clearInterval(timer);
  }, [busy]);

  React.useEffect(() => {
    props.onSessionChange?.({
      messages,
      strategy,
      pinned,
      orchestrate,
    });
  }, [messages, strategy, pinned, orchestrate, props.onSessionChange]);

  const rows = stdout.rows ?? 24;

  const shiftTabRef = React.useRef(false);
  const toggleOrchestrate = React.useCallback(() => {
    setOrchestrate((v) => {
      setNotice(
        v
          ? "orchestration off - plain chat (Shift+Tab)"
          : "orchestration on - the orchestrator may spawn subagents on the best free model for each subtask (Shift+Tab)",
      );
      return !v;
    });
  }, []);

  React.useEffect(() => {
    const onReadable = (): void => {
      try {
        const chunks: Buffer[] = [];
        let chunk: Buffer | null;
        while ((chunk = process.stdin.read()) !== null) chunks.push(chunk);
        if (chunks.length === 0) return;
        if (chunks.some((c) => c.toString().includes("\x1b[Z"))) {
          shiftTabRef.current = true;
        }
        for (let i = chunks.length - 1; i >= 0; i--) {
          process.stdin.unshift(chunks[i]);
        }
      } catch {
        void 0;
      }
    };
    process.stdin.on("readable", onReadable);
    return () => {
      process.stdin.off("readable", onReadable);
    };
  }, []);

  const bufferRef = React.useRef("");
  const setBuffer = (value: string): void => {
    bufferRef.current = value;
    setInput(value);
  };

  async function refreshQuota(): Promise<void> {
    try {
      setQuota(await api.quota());
    } catch {
      void 0;
    }
  }

  async function refreshUsage(): Promise<void> {
    try {
      setUsage(await api.usage());
    } catch {
      void 0;
    }
  }

  async function refreshModels(): Promise<void> {
    try {
      setModels(await api.models());
    } catch (e) {
      setNotice(`error listing models: ${String(e)}`);
    }
  }

  async function refreshProviders(): Promise<void> {
    try {
      const list = await api.providers();
      setNotice(
        list.length
          ? `providers: ${list.map((p) => `${p.id} (${p.models.length} models)`).join(", ")}`
          : "no providers configured - add API keys to keys.json or .env",
      );
    } catch (e) {
      setNotice(`error: ${String(e)}`);
    }
  }

  async function send(text: string): Promise<void> {
    const history: DisplayMessage[] = [
      ...messages,
      { role: "user", content: text, ts: Date.now() },
    ];
    setMessages(history);
    setInput("");
    setBusy(true);
    const items: StreamItem[] = [];
    let model = "";
    try {
      const stream = api.chat({
        messages: history.map((m) => ({ role: m.role, content: m.content })),
        model: pinned,
        strategy,
        agent: orchestrate,
      });
      for await (const ev of stream) {
        if (ev.type === "delta") {
          model = ev.model || model;
          const last = items[items.length - 1];
          if (last && last.kind === "text") {
            last.text += ev.content;
          } else {
            items.push({ kind: "text", text: ev.content, model });
          }
          setStreamItems([...items]);
        } else if (ev.type === "subagent") {
          const line =
            ev.status === "start"
              ? `→ subagent on ${ev.model || "router"}: ${ev.task}`
              : ev.status === "result"
                ? `✓ ${ev.model} returned: ${truncate(ev.output ?? "", 200)}`
                : `✗ subagent error: ${ev.error ?? ""}`;
          items.push({ kind: "agent", text: line, model: ev.model });
          setStreamItems([...items]);
        }
      }
      setStreamItems([]);
      setMessages([
        ...history,
        {
          role: "assistant",
          content: items.map((i) => (i.kind === "agent" ? `\n${i.text}` : i.text)).join(""),
          model,
          ts: Date.now(),
        },
      ]);
      void refreshQuota();
      if (showUsage) void refreshUsage();
    } catch (e) {
      setStreamItems([]);
      setNotice(`error: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function runCommand(raw: string): Promise<void> {
    const [cmd, ...rest] = raw.trim().split(/\s+/);
    const arg = rest.join(" ");
    switch (cmd) {
      case "/help":
        setNotice(HELP.join("\n"));
        break;
      case "/clear":
        setMessages([]);
        setStreamItems([]);
        setNotice("conversation cleared");
        break;
      case "/models":
        setShowModels((s) => !s);
        void refreshModels();
        break;
      case "/model":
        if (!arg || arg === "auto") {
          setPinned(undefined);
          setNotice("model unpinned - router decides");
        } else {
          setPinned(arg);
          setNotice(`pinned to ${arg} (fallbacks still active on failure)`);
        }
        break;
      case "/strategy":
        if (["auto", "cheapest", "balanced", "quality"].includes(arg)) {
          setStrategy(arg);
          setNotice(`strategy set to ${arg}`);
        } else {
          setNotice("usage: /strategy auto | cheapest | balanced | quality");
        }
        break;
      case "/quota":
        setShowQuota((s) => !s);
        void refreshQuota();
        break;
      case "/usage":
        setShowUsage((s) => !s);
        void refreshUsage();
        break;
      case "/providers":
        void refreshProviders();
        break;
      case "/agent":
        toggleOrchestrate();
        break;
      case "/exit":
        exit();
        break;
      default:
        setNotice(`unknown command: ${cmd} (try /help)`);
    }
  }

  useInput((ch, key) => {
    if (key.ctrl && ch === "c") {
      exit();
      return;
    }
    if (busy) return;

    if (key.tab) {
      if (shiftTabRef.current) {
        shiftTabRef.current = false;
        toggleOrchestrate();
        return;
      }
      const matches = commandMatches(bufferRef.current);
      if (matches.length === 1) {
        setBuffer(`${matches[0].name} `);
      }
      return;
    }

    if (key.backspace || key.delete || ch === "\x7f" || ch === "\b") {
      setBuffer(bufferRef.current.slice(0, -1));
      return;
    }
    if (ch.startsWith("\x1b")) return;

    const re = /([^\r\n\t]+)|(\r\n|\r|\n|\t)/g;
    for (const m of ch.matchAll(re)) {
      if (m[2]) {
        const sep = m[2];
        if (sep === "\t") {
          const matches = commandMatches(bufferRef.current);
          if (matches.length === 1) setBuffer(`${matches[0].name} `);
          continue;
        }
        const text = bufferRef.current.trim();
        setBuffer("");
        if (!text) continue;
        if (text.startsWith("/")) void runCommand(text);
        else void send(text);
        continue;
      }
      if (m[1]) setBuffer(bufferRef.current + m[1]);
    }
  });

  const visible = [...messages];

  const matches = commandMatches(input);

  let maxLines = rows - 5;
  if (showQuota) maxLines -= quota.length + 2;
  if (showUsage) maxLines -= Math.min(usage.length, 8) + 2;
  if (showModels) maxLines -= Math.min(models.length, 10) + 2;
  if (matches.length) maxLines -= matches.length + 1;
  if (streamItems.length) maxLines -= Math.min(streamItems.length, 12) + 2;

  const slice = visible.slice(-Math.max(1, maxLines));
  const streamModel =
    [...streamItems].reverse().find((i) => i.kind === "text" && i.model)?.model ?? "";
  const cols = Math.max(40, stdout.columns ?? 100);
  const divider = "─".repeat(Math.min(cols - 2, 160));
  const truncated = messages.length - slice.length;

  return (
    <Box flexDirection="column" height={rows}>
      <Box>
        <Text bold color="cyan">uhuru</Text>
        <Text color="gray"> — intelligence, free.</Text>
        <Box flexGrow={1} justifyContent="flex-end">
          <Text color="gray">
            {providers.length > 0 ? providers.map((p) => p.id).join(" · ") : "no providers"}
          </Text>
        </Box>
      </Box>
      <Text color="gray">{divider}</Text>

      <Box flexDirection="column" flexGrow={1} overflowY="hidden">
        {truncated > 0 && slice.length > 0 && (
          <Text color="gray">▲ {truncated} older message{truncated > 1 ? "s" : ""}</Text>
        )}
        {slice.map((m, i) => (
          <Box key={i} flexDirection="column" marginBottom={1}>
            <Text color={m.role === "user" ? "green" : providerColor(m.model ?? "")}>
              {m.role === "user" ? "you" : `model · ${truncate(m.model ?? "?", 48)}`}
              {m.ts ? <Text color="gray">{` · ${formatClock(m.ts)}`}</Text> : null}
            </Text>
            {m.role === "user" ? (
              <Text color="green" wrap="wrap">
                {m.content}
              </Text>
            ) : (
              <Markdown text={m.content} />
            )}
          </Box>
        ))}
        {streamItems.length > 0 && (
          <Box flexDirection="column" marginBottom={1}>
            <Text color={providerColor(streamModel) || "gray"}>
              model · {truncate(streamModel || "…", 48)}
              <Text color="gray"> · streaming…</Text>
            </Text>
            {streamItems.map((item, i) =>
              item.kind === "text" ? (
                <Text key={i} wrap="wrap" color="white">
                  {item.text}
                </Text>
              ) : (
                <Text key={i} wrap="wrap" color="cyan">
                  {item.text}
                </Text>
              ),
            )}
          </Box>
        )}
        {busy && streamItems.length === 0 && (
          <Text color="gray">
            {SPINNER[spinnerIdx]} thinking…
          </Text>
        )}
        {messages.length === 0 && streamItems.length === 0 && !busy && (
          <Box flexDirection="column">
            <Text color="gray">Uhuru — intelligence, free.</Text>
            <Text color="gray">Welcome. Ask anything — the router picks the best free model.</Text>
            <Text color="gray">Commands: /help · /models · /quota · /usage · /agent (Shift+Tab)</Text>
          </Box>
        )}
      </Box>

      {showModels && (
        <Box flexDirection="column" borderStyle="round" borderColor="cyan" marginTop={0} paddingX={1}>
          <Text bold color="cyan">models</Text>
          {models.slice(0, 10).map((m) => (
            <Text key={m.id} color={m.id === pinned ? "green" : providerColor(m.id)}>
              {m.id.padEnd(52)} q{m.quality}/5 s{m.speed}/5 ctx={Math.round(m.context_window / 1024)}k
              {m.reasoning ? " reasoning" : ""}
              {m.supports_vision ? " vision" : ""}
              {m.id === pinned ? " <pinned>" : ""}
            </Text>
          ))}
          {models.length > 10 && <Text color="gray">... and {models.length - 10} more</Text>}
        </Box>
      )}

      {showQuota && (
        <Box flexDirection="column" borderStyle="round" borderColor="yellow" marginTop={0} paddingX={1}>
          <Text bold color="yellow">quota (60s window)</Text>
          {quota.map((q) => (
            <Text key={q.provider} color={q.blocked ? "red" : "green"}>
              {q.provider.padEnd(10)} {bar(q.rpmLimit ? q.requestsInWindow / q.rpmLimit : 0)}{" "}
              {String(q.requestsInWindow).padStart(3)}/{String(q.rpmLimit ?? "∞").padStart(3)} req ·{" "}
              {formatTokens(q.tokensInWindow).padStart(5)}/{formatTokens(q.tpmLimit ?? 0).padStart(5)} tok
              {q.blocked ? ` ${q.reason}${q.cooldownMs > 0 ? ` ${(q.cooldownMs / 1000).toFixed(0)}s` : ""}` : ""}
              {q.failures > 0 ? ` fails=${q.failures}` : ""}
            </Text>
          ))}
          {quota.length === 0 && <Text color="gray">no providers configured</Text>}
        </Box>
      )}

      {showUsage && (
        <Box flexDirection="column" borderStyle="round" borderColor="magenta" marginTop={0} paddingX={1}>
          <Text bold color="magenta">usage history (most recent)</Text>
          {usage.map((u, i) => (
            <Text key={i} color={u.ok ? providerColor(u.model) : "red"}>
              {formatTime(u.ts)} {truncate(u.model, 42).padEnd(42)} in={String(u.promptTokens).padStart(5)} out={String(u.completionTokens).padStart(5)} {String(u.latencyMs).padStart(5)}ms{u.ok ? "" : " FAILED"}
            </Text>
          ))}
          {usage.length === 0 && <Text color="gray">no requests yet</Text>}
        </Box>
      )}

      {notice && (
        <Box>
          <Text color="cyan">{notice}</Text>
        </Box>
      )}

      {matches.length > 0 && (
        <Box flexDirection="column">
          <Text color="gray">commands</Text>
          {matches.map((c) => {
            const typed = input.slice(1).toLowerCase();
            const hl = 1 + Math.min(typed.length, c.name.length - 1);
            return (
              <Text key={c.name}>
                <Text color="white">{c.name.slice(0, hl)}</Text>
                <Text color="cyan">{c.name.slice(hl)}</Text>
                <Text color="gray">{" ".repeat(Math.max(1, 20 - c.name.length))}{c.desc}</Text>
              </Text>
            );
          })}
        </Box>
      )}

      <Box>
        <Text color={providerColor(streamModel) || "gray"}>
          [{strategy}
          {orchestrate ? "·agent" : ""}
          {pinned ? ` | ${pinned}` : ""}]
        </Text>
        <Text> &gt; {input}</Text>
        {busy ? <Text color="gray">{SPINNER[spinnerIdx]}</Text> : <Text color="gray">▊</Text>}
        <Box flexGrow={1} justifyContent="flex-end">
          <Text color="gray">Tab complete · Shift+Tab agent · /exit</Text>
        </Box>
      </Box>
    </Box>
  );
}
