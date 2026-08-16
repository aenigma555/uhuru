import { loadJSON, saveJSON } from "./storage.js";

export interface UsageEntry {
  ts: number;
  provider: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  latencyMs: number;
  reason: string;
  ok: boolean;
}

export class UsageHistory {
  private entries: UsageEntry[] = [];
  private saveTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private max = 100, private file?: string) {
    if (file) {
      const loaded = loadJSON<UsageEntry[]>(file);
      if (Array.isArray(loaded)) this.entries = loaded.slice(-max);
    }
  }

  record(entry: UsageEntry): void {
    this.entries.push(entry);
    if (this.entries.length > this.max) this.entries.shift();
    if (this.file) {
      clearTimeout(this.saveTimer);
      this.saveTimer = setTimeout(() => this.flush(), 250);
    }
  }

  recent(n = 20): UsageEntry[] {
    return this.entries.slice(-n).reverse();
  }

  flush(): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    if (this.file) saveJSON(this.file, this.entries);
  }
}