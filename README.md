# uhuru — free-model AI harness with a built-in smart router

*Uhuru (oo-HOO-roo) — Swahili: freedom. Intelligence, free.*

Plug your free-tier AI API keys into one place. uhuru routes every
request to the best free model for the task, fails over automatically when a
provider rate-limits you, and ships with a fast terminal (TUI) chat client.

Everything runs in-process: no server, no ports, no network - your API keys
never leave the machine.

```
        uhuru TUI (in-process, no port)
                       │
              router: strategy + task detection + quota/cooldown
   ┌──────────────────────────────────────────────────────────┐
   │ Gemini   Groq   Mistral   OpenRouter:free  Cerebras  ... │
   └──────────────────────────────────────────────────────────┘
```

## Quick start

```bash
npm install
cp keys.example.json keys.json   # add your free API keys (or use .env)
npm run dev                       # starts the TUI
```

Inside the TUI:

```
/help              commands
/models            list available models
/model <id>        pin a model  (e.g. /model gemini/gemini-3.7-flash)
/model auto        unpin - let the router decide
/strategy <s>      smart | frugal | balanced | quality
/quota             live provider quota + cooldown panel
/usage             toggle request usage history
/keys              show all providers and key status
/connect <id>      add an API key (e.g. /connect nvidia)
/providers         list configured providers
/agent             toggle subagent orchestration (or Shift+Tab)
/clear             clear conversation
```

## Adding API keys

The easiest way: in the TUI, run `/keys` to see every provider and its status,
then `/connect <id>` (e.g. `/connect nvidia`) - paste the key, press Enter,
and it's saved to `keys.json` immediately. Cloudflare asks for the token and
account ID in two steps. You can also edit `keys.json` or `.env` manually.

To verify your setup: `npm run check` pings every configured provider and
reports latency.

The interface renders markdown (bold, lists, quotes, code blocks), shows
timestamps and provider-colored model badges per message, and includes an
animated busy indicator, quota progress bars, and Tab-completion.

## Subagent orchestration

Toggle `/agent` and the request is handled by an **orchestrator model** instead
of a single pass. The orchestrator can call a `spawn_subagent` tool; each
subtask it delegates is routed by the router to the best free model for that
specific task, run, and the result is fed back so the orchestrator synthesizes
the final answer.

```
you: "Compare TCP and UDP using subagents..."
        │
        ▼
orchestrator (best tool-capable free model)
        │  spawn_subagent("explain TCP")      spawn_subagent("explain UDP")
        ▼                                     ▼
router → groq/llama-3.3-70b-versatile     router → groq/llama-3.3-70b-versatile
        │                                     │
        └────────────┬────────────────────────┘
                     ▼
        orchestrator synthesizes the answer
```

Subagents are bounded (max 5 orchestrator steps) and the orchestrator answers
simple requests directly without spawning any.

## Smart routing

The default **smart** mode (`/strategy auto`) first **classifies the task
with a cheap free model** (for messages of 40+ characters), which detects
reasoning-heavy work, rates complexity 1-5, and picks a mode (`frugal` /
`balanced` / `quality`). The classification feeds the scoring; if the
classifier fails or the message is short, rule-based detection (keywords,
images, context size) kicks in instead.

The status bar shows the active mode: `smart`, `frugal`, `balanced`,
`quality`, with `·team` appended when subagent orchestration is on.

## Projects and agent permissions

uhuru works inside a **project folder** (default: the folder you launched it
from). Switch it with `/project` (or `/project add` to enter a path). The
status bar shows the current folder (`📁`).

In team mode the orchestrator can use tools inside the project folder:

- `read_file` / `write_file` / `list_dir` — work on files
- `run_command` — run shell commands (working directory = project root)

Anything **outside the project folder** (and destructive or system-wide
commands like `sudo`, `rm -rf /`, `git push`, downloads) requires your
explicit approval: uhuru pauses and asks `allow? [y]es [n]o [Esc] cancel`.
Denied actions return "permission denied" to the agent.

Every request is logged to the usage history (`/usage`): timestamp, model,
prompt/completion tokens, latency, and whether it succeeded.

## Persistence

Your conversation, strategy, pinned model, orchestration toggle, and the
usage history are saved automatically (debounced) and restored on the next
launch. Data lives in your XDG data directory:

```
~/.local/share/uhuru/session.json
~/.local/share/uhuru/history.json
```

Delete `session.json` to start fresh; `/clear` also clears the conversation.

## Free API keys

All providers below offer free tiers. Sign up, grab a key, drop it in
`keys.json` (or export as env vars). Add as many as you like - the router only
uses providers you have keys for.

| Provider        | Signup                                   | Key env               |
| --------------- | ---------------------------------------- | --------------------- |
| Google Gemini   | aistudio.google.com/apikey               | `GEMINI_API_KEY`      |
| Groq            | console.groq.com/keys                    | `GROQ_API_KEY`        |
| Mistral         | console.mistral.ai                       | `MISTRAL_API_KEY`     |
| OpenRouter      | openrouter.ai/keys (use `:free` models)  | `OPENROUTER_API_KEY`  |
| Hugging Face    | huggingface.co/settings/tokens           | `HF_TOKEN`            |
| Cloudflare      | dash.cloudflare.com (Workers AI)         | `CF_API_TOKEN`        |
| NVIDIA          | build.nvidia.com (free API credits)      | `NVIDIA_API_KEY`      |
| OpenCode Zen    | opencode.ai/auth (free models)           | `OPENCODE_ZEN_API_KEY`|

For Cloudflare, also set `CF_ACCOUNT_ID` (found on the Workers AI dashboard) —
it's substituted into the API URL automatically.

All eight are free-tier. Note: GitHub Models was retired in July 2026, and
Cerebras removed its free tier (all models return 402 without billing) — both
were removed from the registry; Z.ai, SambaNova and Cohere no longer
advertise free tiers as of this writing (verify before relying on them).

`keys.json` also accepts custom providers - any OpenAI-compatible endpoint
(e.g. a local Ollama/LM Studio instance):

```json
{
  "keys": { "GEMINI_API_KEY": "..." },
  "customProviders": [
    {
      "id": "ollama",
      "name": "Local Ollama",
      "baseUrl": "http://127.0.0.1:11434/v1",
      "models": [{ "id": "ollama/llama3", "quality": 3, "speed": 4 }]
    }
  ]
}
```

## Free model catalog

uhuru ships with every currently-available free model wired into the router
(config is in `src/config/providers.ts`; ratings are research-informed, and
the router's `auto` strategy picks the best one per task type). Models tagged
`code` are coding-tuned, `reason` are reasoning models, `vision` handle images.

| Provider | Free chat models (best first) |
| -------- | ----------------------------- |
| Gemini   | gemini-3.7-flash (code, reason), gemini-3.6-flash (code), gemini-3.5-flash, gemini-3.5-flash-lite, gemini-3.1-flash-lite, gemini-2.5-flash-lite |
| Groq     | openai/gpt-oss-120b (code), qwen/qwen3.6-27b (code, vision), openai/gpt-oss-20b (code), llama-3.3-70b-versatile, llama-3.1-8b-instant |
| Mistral  | mistral-medium-latest (code), mistral-small-latest, ministral-14b-latest, codestral-latest (code) — *consumes your free-plan credits* |
| OpenRouter (:free) | nvidia/nemotron-3-ultra-550b-a55b (code, reason), nvidia/nemotron-3-super-120b-a12b (code), nvidia/nemotron-3.5-lightning, google/gemma-4-31b-it (vision), google/gemma-4-26b-a4b-it (vision), dots-studio/dots-3-note-preview (vision), cohere/north-mini-code (code), openai/gpt-oss-20b (code), poolside/laguna-s-2.1, nemotron-3-nano-omni-30b (reason, vision), poolside/laguna-xs-2.1, nemotron-3-nano-30b, nemotron-nano-12b-v2-vl (vision), nemotron-nano-9b-v2, liquid/lfm-2.5-2.6b |
| OpenCode Zen | deepseek-v4-flash-free (code, reason), nemotron-3-ultra-free (code, reason), big-pickle (reason), nemotron-3.5-lightning-free, hy3-free (reason), mimo-v2.5-free (vision), laguna-s-2.1-free |
| Hugging Face | moonshotai/Kimi-K3 (code, reason, vision), zai-org/GLM-5.2 (code, reason), MiniMaxAI/MiniMax-M3 (code, reason, vision), moonshotai/Kimi-K2.7-Code (code), deepseek-ai/DeepSeek-V4-Flash-0731 (code, reason) |
| Cloudflare | @cf/openai/gpt-oss-120b (code), @cf/openai/gpt-oss-20b (code), @cf/meta/llama-4-scout-17b-16e-instruct (vision), @cf/google/gemma-4-26b-a4b-it (vision), @cf/zai-org/glm-4.7-flash, @cf/nvidia/nemotron-3-120b-a12b (code), @cf/mistralai/mistral-small-3.1-24b-instruct, @cf/meta/llama-3.3-70b-instruct-fp8-fast, @cf/qwen/qwen3-30b-a3b-fp8, @cf/qwen/qwen2.5-coder-32b-instruct (code), @cf/deepseek-ai/deepseek-r1-distill-qwen-32b (reason), @cf/qwen/qwq-32b (reason), @cf/meta/llama-3.1-8b-instruct-fp8, @cf/ibm-granite/granite-4.0-h-micro |

**Free-tier caveats (as of Aug 2026):**
- Mistral no longer offers free chat models — the key works but bills against
  the free plan's monthly credit allowance.
- Hugging Face gates free use behind a small monthly credit pool; unpriced
  models (featherless/zai/fireworks) are effectively free. Treat the
  occasional "credits depleted" 429 as a failover, not a block.
- Cloudflare free is capped at 10k neurons/day; the frontier models
  (glm-5.2, kimi-k2.x, deepseek-v4) are **paid-only** there and are excluded.
- HF `DeepSeek-V4-Flash`/`V4-Pro` current revisions are paid — the `-0731` /
  `-0813` snapshots are free and are what's configured.

## Routing

Every request gets an ordered candidate list:

1. **Pinned model** if you set one with `/model` - still fails over on error.
2. **Scored candidates** by strategy:
   - `auto` (default) - inspects the conversation and routes per task:
     **coding** requests (code, function, bug, api, refactor…) prefer
     coding-tuned models, **reasoning** requests prefer reasoning models,
     images only reach vision models, long conversations prefer big context
     windows, everything else goes to the fastest best-quality model.
   - `frugal` / `balanced` / `quality` (internally `cheapest` etc.) -
     fixed weighting of speed/quality.
3. **Tie rotation** - equal-scoring models rotate round-robin (per strategy),
   so the harness spreads load across providers instead of always hitting the
   same one.
4. **Quota filter** - providers in cooldown (429s, exponential backoff) or at
   their free-tier RPM limit are skipped.
5. **Failover** - on 429 / 5xx / network error the router silently retries
   the next candidate and cools down the failing provider.

## Development

```bash
npm run build     # strict TypeScript build
npm test          # smoke test: mock providers, proves failover on 429
npm run dev       # run the TUI (no reload)
npm run dev:watch # run with auto-restart on file save
npm run mock      # standalone mock provider (for manual testing)
npm run real      # integration test against your real API keys
npm run check     # ping every configured provider and report latency
```

`dev:watch` restarts the app whenever you save a file in `src/`, without
grabbing the terminal's Enter key. Note: a restart resets the in-memory
conversation (the app is a single in-process process - no server).

## Roadmap

- Per-request cost/quality logging and provider analytics
- Multiple conversations (named sessions, switch between them)
- Vision/image support polish (remote image URLs)

## License

MIT