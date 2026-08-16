import { estimateTokens } from "../core/estimate.js";
import { QuotaTracker } from "../quota.js";
import type { ChatMessage, ModelEntry, Provider, TaskHints } from "../types.js";
import { detectTask, isStrategy, scoreModel, type Strategy } from "./strategies.js";

export interface RouteDecision {
  provider: Provider;
  model: ModelEntry;
  reason: string;
}

export interface RouteRequest {
  model?: string;
  strategy?: string;
  messages: ChatMessage[];
  requireTools?: boolean;
  hints?: TaskHints;
}

function matchModel(provider: Provider, want: string): ModelEntry | undefined {
  const q = want.toLowerCase();
  return provider.models.find(
    (model) =>
      model.id.toLowerCase() === q ||
      model.upstreamModel.toLowerCase() === q ||
      (q.includes("/") && model.id.toLowerCase().endsWith(q.split("/").pop() ?? "")),
  );
}

export class Router {
  constructor(
    private providers: Provider[],
    private quota: QuotaTracker,
    private hasKey: (provider: Provider) => boolean,
  ) {}

  configuredProviders(): Provider[] {
    return this.providers.filter((p) => this.hasKey(p));
  }

  allModels(): ModelEntry[] {
    return this.configuredProviders().flatMap((p) => p.models);
  }

  findModel(want: string | undefined): { provider: Provider; model: ModelEntry } | null {
    if (!want) return null;
    for (const provider of this.configuredProviders()) {
      const model = matchModel(provider, want);
      if (model) return { provider, model };
    }
    return null;
  }

  chain(req: RouteRequest): RouteDecision[] {
    const pinned = this.findModel(req.model);
    const strategy: Strategy = isStrategy(req.strategy) ? req.strategy : "auto";
    const hints = req.hints ?? detectTask(req.messages);
    const incomingTokens = estimateTokens(req.messages);
    const decisions: RouteDecision[] = [];

    if (pinned) {
      decisions.push({
        provider: pinned.provider,
        model: pinned.model,
        reason: `pinned to ${pinned.model.id}`,
      });
    }

    const scored: Array<{ provider: Provider; model: ModelEntry; score: number }> = [];
    for (const provider of this.configuredProviders()) {
      if (!pinned || provider.id !== pinned.provider.id) {
        for (const model of provider.models) {
          if (pinned && model.id === pinned.model.id) continue;
          if (req.requireTools && !model.supportsTools) continue;
          const ratio = this.quota.canUse(provider.id, model.freeRpm, model.freeTpm, incomingTokens)
            ? 1
            : 0;
          scored.push({
            provider,
            model,
            score: scoreModel(model, hints, strategy, ratio),
          });
        }
      }
    }
    scored.sort((a, b) => b.score - a.score);

    for (const s of scored) {
      decisions.push({
        provider: s.provider,
        model: s.model,
        reason: `strategy ${strategy} score ${s.score.toFixed(1)}${pinned ? " (fallback)" : ""}`,
      });
    }
    return decisions;
  }

  pick(req: RouteRequest): RouteDecision | null {
    const incomingTokens = estimateTokens(req.messages);
    const chain = this.chain(req);
    for (const decision of chain) {
      if (
        this.quota.canUse(
          decision.provider.id,
          decision.model.freeRpm,
          decision.model.freeTpm,
          incomingTokens,
        )
      ) {
        return decision;
      }
    }
    return null;
  }
}
