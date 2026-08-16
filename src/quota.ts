const WINDOW_MS = 60_000;
const MAX_BACKOFF_MS = 300_000;

export type QuotaReason = "none" | "cooldown" | "rpm" | "tpm";

interface TokenRecord {
  at: number;
  tokens: number;
}

export interface QuotaStatus {
  providerId: string;
  requestsInWindow: number;
  rpmLimit: number | undefined;
  tokensInWindow: number;
  tpmLimit: number | undefined;
  cooldownMs: number;
  failures: number;
  blocked: boolean;
  reason: QuotaReason;
}

export class QuotaTracker {
  private hits = new Map<string, number[]>();
  private tokenHits = new Map<string, TokenRecord[]>();
  private cooldownUntil = new Map<string, number>();
  private failures = new Map<string, number>();
  private windowMs: number;

  constructor(windowMs = WINDOW_MS) {
    this.windowMs = windowMs;
  }

  private prune(providerId: string, now: number) {
    const cutoff = now - this.windowMs;
    const hits = this.hits.get(providerId);
    if (hits) {
      while (hits.length > 0 && hits[0] <= cutoff) hits.shift();
      if (hits.length === 0) this.hits.delete(providerId);
    }
    const tokens = this.tokenHits.get(providerId);
    if (tokens) {
      while (tokens.length > 0 && tokens[0].at <= cutoff) tokens.shift();
      if (tokens.length === 0) this.tokenHits.delete(providerId);
    }
  }

  private tokensUsed(providerId: string): number {
    return (
      this.tokenHits.get(providerId)?.reduce((sum, r) => sum + r.tokens, 0) ?? 0
    );
  }

  canUse(
    providerId: string,
    rpm: number | undefined,
    tpm: number | undefined,
    incomingTokens = 0,
  ): boolean {
    const now = Date.now();
    const until = this.cooldownUntil.get(providerId);
    if (until !== undefined && now < until) return false;
    this.prune(providerId, now);
    if (rpm !== undefined && (this.hits.get(providerId)?.length ?? 0) >= rpm) {
      return false;
    }
    if (tpm !== undefined && this.tokensUsed(providerId) + incomingTokens > tpm) {
      return false;
    }
    return true;
  }

  recordUsage(providerId: string, tokens = 0): void {
    const now = Date.now();
    this.prune(providerId, now);
    const hits = this.hits.get(providerId) ?? [];
    hits.push(now);
    this.hits.set(providerId, hits);
    if (tokens > 0) {
      const tokenHits = this.tokenHits.get(providerId) ?? [];
      tokenHits.push({ at: now, tokens });
      this.tokenHits.set(providerId, tokenHits);
    }
  }

  recordFailure(providerId: string): void {
    const fails = (this.failures.get(providerId) ?? 0) + 1;
    this.failures.set(providerId, fails);
    const backoff = Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** fails);
    this.cooldownUntil.set(providerId, Date.now() + backoff);
  }

  recordSuccess(providerId: string): void {
    this.failures.set(providerId, 0);
    this.cooldownUntil.delete(providerId);
  }

  cooldownRemaining(providerId: string): number {
    const until = this.cooldownUntil.get(providerId);
    if (until === undefined) return 0;
    return Math.max(0, until - Date.now());
  }

  status(
    providerId: string,
    rpm: number | undefined,
    tpm: number | undefined,
  ): QuotaStatus {
    const now = Date.now();
    this.prune(providerId, now);
    const used = this.hits.get(providerId)?.length ?? 0;
    const tokens = this.tokensUsed(providerId);
    const cooldownMs = this.cooldownRemaining(providerId);
    let reason: QuotaReason = "none";
    if (cooldownMs > 0) reason = "cooldown";
    else if (rpm !== undefined && used >= rpm) reason = "rpm";
    else if (tpm !== undefined && tokens >= tpm) reason = "tpm";
    return {
      providerId,
      requestsInWindow: used,
      rpmLimit: rpm,
      tokensInWindow: tokens,
      tpmLimit: tpm,
      cooldownMs,
      failures: this.failures.get(providerId) ?? 0,
      blocked: reason !== "none",
      reason,
    };
  }
}