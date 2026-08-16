import React, { useState } from "react";
import { Box, Text, useApp, useInput, useStdout } from "ink";
import { basename } from "node:path";
import type { SessionState } from "../session.js";
import type { HarnessApi, ModelInfo, ProjectInfo, ProviderInfo, QuotaInfo, UsageInfo } from "./client.js";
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

const STRATEGY_LABELS: Record<string, string> = {
  auto: "smart",
  cheapest: "frugal",
  balanced: "balanced",
  quality: "quality",
};

function strategyLabel(s: string): string {
  return STRATEGY_LABELS[s] ?? s;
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
  { name: "/strategy <s>", desc: "smart | frugal | balanced | quality" },
  { name: "/quota", desc: "toggle provider quota panel" },
  { name: "/usage", desc: "toggle request usage history" },
  { name: "/keys", desc: "show provider key status" },
  { name: "/connect <id>", desc: "add an API key (e.g. /connect nvidia)" },
  { name: "/project", desc: "show/switch working folder" },
  { name: "/project add", desc: "add a project folder" },
  { name: "/providers", desc: "list configured providers" },
  { name: "/agent", desc: "toggle subagent team mode (Shift+Tab)" },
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

const STRATEGY_COLORS: Record<string, string> = {
  auto: "cyan",
  cheapest: "green",
  balanced: "blue",
  quality: "magenta",
};

const UHURU_LOGO = [
  "▄▄▄▄▄▄ ██  ██ ▄▄▄▄▄▄ █████▄ ▄▄▄▄▄▄",
  "██  ██ ██  ██ ██  ██ ██▄▄██ ██  ██",
  "██  ██ ██████ ██  ██ █████▀ ██  ██",
  "██▄▄██ ██  ██ ██▄▄██ ██▀▀▄▄ ██▄▄██",
  "▀▀▀▀▀▀ ██  ██ ▀▀▀▀▀▀ ██  ██ ▀▀▀▀▀▀",
];

export interface HarnessAppProps {
  api: HarnessApi;
  initialMessages?: Array<{ role: string; content: string; model?: string }>;
  initialStrategy?: string;
  initialPinned?: string;
  initialOrchestrate?: boolean;
  initialProject?: string;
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
  const [project, setProject] = useState<string>(props.initialProject ?? process.cwd());
  const [showQuota, setShowQuota] = useState(false);
  const [showModels, setShowModels] = useState(false);
  const [showUsage, setShowUsage] = useState(false);
  const [showKeys, setShowKeys] = useState(false);
  const [showProjectPanel, setShowProjectPanel] = useState(false);
  const [allProvs, setAllProvs] = useState<ProviderInfo[]>([]);
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [approval, setApproval] = useState<{ id: string; tool: string; detail: string } | null>(null);
  const [keyEntry, setKeyEntry] = useState<string | null>(null);
  const [keyEntryId, setKeyEntryId] = useState("");
  const [keyEntryEnv, setKeyEntryEnv] = useState("");
  const [keyEntryStage, setKeyEntryStage] = useState<"token" | "account">("token");
  const [projectEntry, setProjectEntry] = useState<string | null>(null);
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
      project,
    });
  }, [messages, strategy, pinned, orchestrate, project, props.onSessionChange]);

  const rows = stdout.rows ?? 24;

  const shiftTabRef = React.useRef(false);
  const toggleOrchestrate = React.useCallback(() => {
    setOrchestrate((v) => {
      setNotice(
        v
          ? "team mode off - plain chat (Shift+Tab)"
          : "team mode on - an orchestrator may spawn subagents on the best free model for each subtask (Shift+Tab)",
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

  async function refreshAllProviders(): Promise<void> {
    try {
      setAllProvs(await api.allProviders());
    } catch {
      void 0;
    }
  }

  async function refreshProjects(): Promise<void> {
    try {
      setProjects(await api.projects());
    } catch {
      void 0;
    }
  }

  async function switchProject(path: string): Promise<void> {
    await api.setProject(path);
    setProject(path);
    setNotice(`project: ${path}`);
    void refreshProjects();
  }

  function startProjectEntry(): void {
    setProjectEntry("");
    setNotice("enter a folder path for the project, then press Enter (Esc to cancel)");
  }

  async function submitProjectEntry(): Promise<void> {
    const path = (projectEntry ?? "").trim();
    if (!path) return;
    setProjectEntry(null);
    await switchProject(path);
  }

  function startKeyEntry(prov: ProviderInfo): void {
    setKeyEntryId(prov.id);
    setKeyEntryEnv(envFor(prov.id));
    setKeyEntryStage("token");
    setKeyEntry("");
    setNotice(`paste your ${prov.name} API key, then press Enter (Esc to cancel)`);
  }

  async function submitKeyEntry(forced?: string): Promise<void> {
    const key = (forced ?? keyEntry ?? "").trim();
    if (!key) return;
    if (keyEntryId === "cloudflare" && keyEntryStage === "token") {
      api.setKey("CF_API_TOKEN", key).catch(() => void 0);
      setKeyEntryStage("account");
      setKeyEntry("");
      setNotice("token saved - now paste your Cloudflare Account ID, then press Enter");
      return;
    }
    const env = keyEntryId === "cloudflare" && keyEntryStage === "account" ? "CF_ACCOUNT_ID" : keyEntryEnv;
    await api.setKey(env, key);
    setKeyEntry(null);
    setKeyEntryId("");
    setNotice(`${keyEntryId} configured - ready to use`);
    void refreshAllProviders();
    void refreshQuota();
  }

  function envFor(id: string): string {
    const map: Record<string, string> = {
      gemini: "GEMINI_API_KEY",
      groq: "GROQ_API_KEY",
      mistral: "MISTRAL_API_KEY",
      openrouter: "OPENROUTER_API_KEY",
      "opencode-zen": "OPENCODE_ZEN_API_KEY",
      huggingface: "HF_TOKEN",
      cloudflare: "CF_API_TOKEN",
      nvidia: "NVIDIA_API_KEY",
    };
    return map[id] ?? `${id.toUpperCase()}_API_KEY`;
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
              ? `✦ subagent on ${ev.model || "router"}: ${ev.task}`
              : ev.status === "result"
                ? `✓ ${ev.model} returned: ${truncate(ev.output ?? "", 200)}`
                : `✗ subagent error: ${ev.error ?? ""}`;
          items.push({ kind: "agent", text: line, model: ev.model });
          setStreamItems([...items]);
        } else if (ev.type === "tool") {
          const line =
            ev.status === "start"
              ? `🔧 ${ev.tool} ${truncate(ev.detail, 100)}`
              : ev.status === "result"
                ? `✓ ${ev.tool}: ${truncate(ev.detail, 200)}`
                : `✗ ${ev.tool}: ${truncate(ev.detail, 200)}`;
          items.push({ kind: "agent", text: line, model });
          setStreamItems([...items]);
        } else if (ev.type === "permission") {
          setApproval({ id: ev.id, tool: ev.tool, detail: ev.detail });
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
          setNotice(`strategy set to ${arg} (${strategyLabel(arg)})`);
        } else {
          setNotice("usage: /strategy smart | frugal | balanced | quality");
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
      case "/keys":
        setShowKeys((s) => !s);
        void refreshAllProviders();
        break;
      case "/project": {
        const known = await api.projects();
        setProjects(known);
        if (!arg) {
          setShowProjectPanel((s) => !s);
        } else if (arg === "add") {
          setShowProjectPanel(true);
          startProjectEntry();
        } else if (arg === "default") {
          await switchProject(process.cwd());
        } else {
          const match = known.find((p) => p.name === arg || p.path === arg);
          if (match) {
            await switchProject(match.path);
          } else if (arg.startsWith("/") || arg.startsWith("~") || arg.startsWith(".")) {
            await switchProject(arg.replace(/^~/, process.env.HOME ?? ""));
          } else {
            setNotice(`unknown project: ${arg} (use /project add, or a folder path)`);
          }
        }
        break;
      }
      case "/connect": {
        const provs = await api.allProviders();
        setAllProvs(provs);
        if (!arg) {
          setShowKeys(true);
        } else {
          const prov = provs.find((p) => p.id === arg);
          if (!prov) setNotice(`unknown provider: ${arg} (see /keys for the list)`);
          else startKeyEntry(prov);
        }
        break;
      }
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

    if (approval !== null) {
      const allow = key.return || ch === "y" || ch === "Y";
      const deny = ch === "n" || ch === "N" || key.escape;
      if (allow || deny) {
        const id = approval.id;
        setApproval(null);
        void api.respondPermission(id, allow);
      }
      return;
    }

    if (busy) return;

    if (projectEntry !== null) {
      if (key.escape || (key.ctrl && ch === "g")) {
        setProjectEntry(null);
        setNotice("project entry cancelled");
        return;
      }
      if (key.return || /\r\n|\r|\n/.test(ch)) {
        setProjectEntry((v) => v ?? "");
        void submitProjectEntry();
        return;
      }
      if (key.backspace || key.delete || ch === "\x7f" || ch === "\b") {
        setProjectEntry((v) => (v ?? "").slice(0, -1));
        return;
      }
      if (ch.startsWith("\x1b")) return;
      let text = projectEntry ?? "";
      const re = /([^\r\n]+)|(\r\n|\r|\n)/g;
      for (const m of ch.matchAll(re)) {
        if (m[1]) text += m[1];
      }
      if (text !== projectEntry) setProjectEntry(text);
      return;
    }

    if (keyEntry !== null) {
      if (key.escape || (key.ctrl && ch === "g")) {
        setKeyEntry(null);
        setKeyEntryId("");
        setNotice("key entry cancelled");
        return;
      }
      if (key.backspace || key.delete || ch === "\x7f" || ch === "\b") {
        setKeyEntry((k) => (k ?? "").slice(0, -1));
        return;
      }
      if (ch.startsWith("\x1b")) return;
      let text = keyEntry ?? "";
      const re = /([^\r\n]+)|(\r\n|\r|\n)/g;
      for (const m of ch.matchAll(re)) {
        if (m[2]) {
          setKeyEntry(text);
          if (text.trim()) void submitKeyEntry(text);
          return;
        }
        if (m[1]) text += m[1];
      }
      if (text !== (keyEntry ?? "")) setKeyEntry(text);
      return;
    }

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
  const divider = "═".repeat(Math.min(cols - 2, 160));
  const truncated = messages.length - slice.length;
  const userWidth = Math.max(40, Math.floor(cols * 0.78));
  const links = providers.map((p) => p.id).join(" · ");
  const linkLabel = links.length > 62 ? `links: ${links.slice(0, 59)}…` : `links: ${links}`;

  return (
    <Box flexDirection="column" height={rows}>
      <Box>
        <Text bold color="cyan">
          {"╔ uhuru ═ intelligence, free"}
        </Text>
        <Box flexGrow={1} justifyContent="flex-end">
          <Text color="gray" dimColor wrap="truncate-end">
            {linkLabel}
          </Text>
        </Box>
        <Text bold color="cyan">
          {" ╗"}
        </Text>
      </Box>
      <Text color="cyan" dimColor>
        {divider}
      </Text>

      <Box flexDirection="column" flexGrow={1} overflowY="hidden">
        {truncated > 0 && slice.length > 0 && (
          <Text color="gray" dimColor>
            ▲ {truncated} older message{truncated > 1 ? "s" : ""}
          </Text>
        )}
        {slice.map((m, i) => (
          <Box key={i} flexDirection="column" marginBottom={1}>
            {m.role === "user" ? (
              <>
                <Box justifyContent="flex-end">
                  <Text color="green" bold>
                    you
                  </Text>
                  <Text color="gray" dimColor>{` ▸ ${formatClock(m.ts)}`}</Text>
                </Box>
                <Box justifyContent="flex-end">
                  <Box width={userWidth}>
                    <Text color="green" wrap="wrap">
                      {m.content}
                    </Text>
                  </Box>
                </Box>
              </>
            ) : (
              <>
                <Text color={providerColor(m.model ?? "")}>
                  {"◈ "}
                  {`model · ${truncate(m.model ?? "?", 44)}`}
                  {m.ts ? <Text color="gray" dimColor>{` · ${formatClock(m.ts)}`}</Text> : null}
                </Text>
                <Markdown text={m.content} />
              </>
            )}
          </Box>
        ))}
        {streamItems.length > 0 && (
          <Box flexDirection="column" marginBottom={1}>
            <Text color={providerColor(streamModel) || "gray"}>
              {busy ? <Text color="gray">{SPINNER[spinnerIdx]} </Text> : null}
              {"◈ "}
              {`model · ${truncate(streamModel || "…", 44)}`}
              <Text color="gray" dimColor>
                {" ◜ streaming"}
              </Text>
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
          <Box flexDirection="column" marginTop={1} marginBottom={1}>
            <Box flexDirection="column" borderStyle="double" borderColor="cyan" paddingX={2} paddingY={1}>
              {UHURU_LOGO.map((line) => (
                <Text key={line} color="cyan" bold>
                  {line}
                </Text>
              ))}
              <Text color="gray">
                {"  — intelligence, free."}
              </Text>
            </Box>
            <Text color="gray">
              {"◈ "}
              welcome, operator. the router picks the best free model for every task.
            </Text>
            <Text color="gray" dimColor>
              {"◈ "}
              commands: /help · /keys · /connect · /project · /agent (Shift+Tab)
            </Text>
          </Box>
        )}
      </Box>

      {showModels && (
        <Box flexDirection="column" borderStyle="round" borderColor="cyan" marginTop={0} paddingX={1}>
          <Text bold color="cyan">◈ MODELS</Text>
          {models.slice(0, 10).map((m) => (
            <Text key={m.id} color={m.id === pinned ? "green" : providerColor(m.id)}>
              {m.id.padEnd(50)} q{m.quality}/5 s{m.speed}/5 ctx={Math.round(m.context_window / 1024)}k
              {m.reasoning ? " reasoning" : ""}
              {m.supports_vision ? " vision" : ""}
              {m.id === pinned ? " <pinned>" : ""}
            </Text>
          ))}
          {models.length > 10 && <Text color="gray" dimColor>... and {models.length - 10} more</Text>}
        </Box>
      )}

      {showQuota && (
        <Box flexDirection="column" borderStyle="round" borderColor="yellow" marginTop={0} paddingX={1}>
          <Text bold color="yellow">◈ QUOTA (60s window)</Text>
          {quota.map((q) => (
            <Text key={q.provider} color={q.blocked ? "red" : "green"}>
              {q.provider.padEnd(10)} {bar(q.rpmLimit ? q.requestsInWindow / q.rpmLimit : 0)}{" "}
              {String(q.requestsInWindow).padStart(3)}/{String(q.rpmLimit ?? "∞").padStart(3)} req ·{" "}
              {formatTokens(q.tokensInWindow).padStart(5)}/{formatTokens(q.tpmLimit ?? 0).padStart(5)} tok
              {q.blocked ? ` ${q.reason}${q.cooldownMs > 0 ? ` ${(q.cooldownMs / 1000).toFixed(0)}s` : ""}` : ""}
              {q.failures > 0 ? ` fails=${q.failures}` : ""}
            </Text>
          ))}
          {quota.length === 0 && <Text color="gray" dimColor>no providers configured</Text>}
        </Box>
      )}

      {showUsage && (
        <Box flexDirection="column" borderStyle="round" borderColor="magenta" marginTop={0} paddingX={1}>
          <Text bold color="magenta">◈ USAGE LOG</Text>
          {usage.map((u, i) => (
            <Text key={i} color={u.ok ? providerColor(u.model) : "red"}>
              {formatTime(u.ts)} {truncate(u.model, 40).padEnd(40)} in={String(u.promptTokens).padStart(5)} out={String(u.completionTokens).padStart(5)} {String(u.latencyMs).padStart(5)}ms{u.ok ? "" : " FAILED"}
            </Text>
          ))}
          {usage.length === 0 && <Text color="gray" dimColor>no requests yet</Text>}
        </Box>
      )}

      {showKeys && (
        <Box flexDirection="column" borderStyle="round" borderColor="green" marginTop={0} paddingX={1}>
          <Text bold color="green">◈ KEY STATUS (/connect &lt;id&gt; to add)</Text>
          {allProvs.map((p) => (
            <Text key={p.id} color={p.configured ? "green" : "gray"}>
              {p.configured ? "✓ " : "✗ "}
              {p.id.padEnd(14)}
              {p.name.padEnd(36)}
              {envFor(p.id)}
            </Text>
          ))}
        </Box>
      )}

      {showProjectPanel && (
        <Box flexDirection="column" borderStyle="round" borderColor="blue" marginTop={0} paddingX={1}>
          <Text bold color="blue">◈ PROJECT</Text>
          <Text color="green">
            {"current: "}
            {project}
          </Text>
          {projects.map((p) => (
            <Text key={p.path} color={p.path === project ? "green" : "gray"}>
              {p.path === project ? "✓ " : "  "}
              {p.name.padEnd(20)}
              {p.path}
            </Text>
          ))}
          {projects.length === 0 && (
            <Text color="gray" dimColor>
              no saved projects - use /project add or /project &lt;folder-path&gt;
            </Text>
          )}
        </Box>
      )}

      {notice && (
        <Box>
          <Text color={notice.toLowerCase().startsWith("error") ? "red" : "cyan"}>
            {notice.toLowerCase().startsWith("error") ? "✖ " : "✦ "}
            {notice}
          </Text>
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

      {approval !== null ? (
        <Box flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={1}>
          <Text color="yellow" bold>
            {"⚠ PERMISSION REQUESTED"}
          </Text>
          <Text color="yellow">
            {"  "}
            {approval.detail}
          </Text>
          <Text color="gray">
            {"  allow? [y]es  [n]o  [Esc] cancel"}
          </Text>
        </Box>
      ) : projectEntry !== null ? (
        <Box>
          <Text color="blue" bold>
            {"╭ project ╮ "}
          </Text>
          <Text color="blue">{projectEntry}</Text>
          <Text color="gray">▊</Text>
          <Box flexGrow={1} justifyContent="flex-end">
            <Text color="gray">Enter set · Esc cancel</Text>
          </Box>
        </Box>
      ) : keyEntry !== null ? (
        <Box>
          <Text color="green" bold>
            {"╭ key ╮ "}
          </Text>
          <Text color="green">{keyEntryId}</Text>
          <Text color="gray">
            {keyEntryStage === "account" ? " (account id) " : " "}
          </Text>
          <Text>{keyEntry}</Text>
          {keyEntry ? <Text color="gray"> </Text> : null}
          <Text color="gray">▊</Text>
          <Box flexGrow={1} justifyContent="flex-end">
            <Text color="gray">Enter save · Esc cancel</Text>
          </Box>
        </Box>
      ) : (
        <Box>
          <Text color="cyan" bold>
            {"▛"}
          </Text>
          <Text color={STRATEGY_COLORS[strategy] ?? "cyan"} bold>
            {` ${strategyLabel(strategy).toUpperCase()}${orchestrate ? "·TEAM" : ""} `}
          </Text>
          <Text color="cyan" bold>
            {"▜"}
          </Text>
          <Text color="blue" dimColor>
            {` 📁 ${truncate(basename(project), 24)}`}
          </Text>
          <Text color="cyan">
            {pinned ? ` ◈ ${truncate(pinned, 26)}` : " ◈"}
          </Text>
          <Text color="gray">{" ▸"}</Text>
          <Text> {input}</Text>
          {busy ? <Text color="gray">{SPINNER[spinnerIdx]}</Text> : <Text color="gray">▊</Text>}
          <Box flexGrow={1} justifyContent="flex-end">
            <Text color="gray" dimColor>
              {"tab⭾ · ⇧tab team · /exit"}
            </Text>
          </Box>
        </Box>
      )}
    </Box>
  );
}
