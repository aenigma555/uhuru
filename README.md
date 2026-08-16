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
/strategy <s>      auto | cheapest | balanced | quality
/quota             live provider quota + cooldown panel
/usage             toggle request usage history
/providers         list configured providers
/agent             toggle subagent orchestration (or Shift+Tab)
/clear             clear conversation
```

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

## Smart routing (auto strategy)

With the `auto` strategy the router first **classifies the task with a cheap
free model** (for messages of 40+ characters), which detects reasoning-heavy
work, rates complexity 1-5, and picks a strategy (`cheapest` / `balanced` /
`quality`). The classification feeds the scoring; if the classifier fails or
the message is short, rule-based detection (keywords, images, context size)
kicks in instead.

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
| Cerebras        | cloud.cerebras.ai                        | `CEREBRAS_API_KEY`    |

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

## Routing

Every request gets an ordered candidate list:

1. **Pinned model** if you set one with `/model` - still fails over on error.
2. **Scored candidates** by strategy:
   - `auto` (default) - inspects the conversation: reasoning keywords prefer
     reasoning models, images only reach vision models, long conversations
     prefer big context windows, everything else goes to the fastest model.
   - `cheapest` / `balanced` / `quality` - fixed weighting of speed/quality.
3. **Quota filter** - providers in cooldown (429s, exponential backoff) or at
   their free-tier RPM limit are skipped.
4. **Failover** - on 429 / 5xx / network error the router silently retries
   the next candidate and cools down the failing provider.

## Development

```bash
npm run build     # strict TypeScript build
npm test          # smoke test: mock providers, proves failover on 429
npm run dev       # run the TUI (no reload)
npm run dev:watch # run with auto-restart on file save
npm run mock      # standalone mock provider (for manual testing)
npm run real      # integration test against your real API keys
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