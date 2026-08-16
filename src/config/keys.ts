import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Provider } from "../types.js";

export interface CustomProviderConfig {
  id: string;
  name: string;
  baseUrl: string;
  keyEnv?: string;
  key?: string;
  models: Array<{
    id: string;
    upstreamModel?: string;
    contextWindow?: number;
    quality?: number;
    speed?: number;
    supportsTools?: boolean;
    supportsVision?: boolean;
    reasoning?: boolean;
    tags?: string[];
  }>;
}

export interface KeyStoreConfig {
  keys: Record<string, string>;
  customProviders: CustomProviderConfig[];
}

export class KeyStore {
  private keys: Record<string, string>;

  constructor(private config: KeyStoreConfig) {
    this.keys = config.keys;
  }

  get customProviders(): CustomProviderConfig[] {
    return this.config.customProviders;
  }

  get(keyEnv: string): string | undefined {
    return process.env[keyEnv] ?? this.keys[keyEnv];
  }

  set(keyEnv: string, value: string): void {
    this.keys[keyEnv] = value;
    this.persist();
  }

  persist(): void {
    try {
      const filePath = path.resolve(process.cwd(), "keys.json");
      const raw: Record<string, unknown> = existsSync(filePath)
        ? (JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>)
        : {};
      const keys = { ...(raw.keys as Record<string, string> | undefined), ...this.keys };
      const out: Record<string, unknown> = {
        keys,
        customProviders: raw.customProviders ?? [],
      };
      writeFileSync(filePath, JSON.stringify(out, null, 2));
    } catch (err) {
      console.warn(`warn: could not save keys: ${String(err)}`);
    }
  }

  hasKey(provider: Provider): boolean {
    const direct = (provider as Provider & { key?: string }).key;
    if (direct) return true;
    return this.get(provider.keyEnv) !== undefined;
  }

  providerKey(provider: Provider): string | undefined {
    const direct = (provider as Provider & { key?: string }).key;
    return direct ?? this.get(provider.keyEnv);
  }
}

export function loadKeys(): KeyStore {
  const dotenv = loadDotEnv();
  const filePath = path.resolve(process.cwd(), "keys.json");
  let fileConfig: KeyStoreConfig = { keys: {}, customProviders: [] };
  if (existsSync(filePath)) {
    try {
      const raw = JSON.parse(readFileSync(filePath, "utf8"));
      fileConfig = {
        keys: raw.keys ?? raw,
        customProviders: raw.customProviders ?? [],
      };
      if (!fileConfig.keys || typeof fileConfig.keys !== "object") {
        fileConfig.keys = raw.keys ?? {};
      }
    } catch {
      console.error("warn: keys.json exists but is not valid JSON");
    }
  }
  const keys: Record<string, string> = { ...fileConfig.keys };
  for (const [k, v] of Object.entries(dotenv)) {
    if (!(k in keys)) keys[k] = v;
  }
  return new KeyStore({ keys, customProviders: fileConfig.customProviders });
}

function loadDotEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  const filePath = path.resolve(process.cwd(), ".env");
  if (!existsSync(filePath)) return out;
  for (const line of readFileSync(filePath, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    if (key) out[key] = value;
  }
  return out;
}

export function mergeCustomProviders(
  base: Provider[],
  configs: CustomProviderConfig[],
): Provider[] {
  const providers = [...base];
  for (const c of configs) {
    providers.push({
      id: c.id,
      name: c.name,
      kind: "openai",
      baseUrl: c.baseUrl.replace(/\/$/, ""),
      keyEnv: c.keyEnv ?? `${c.id.toUpperCase()}_API_KEY`,
      models: c.models.map((mm) => ({
        id: mm.id,
        providerId: c.id,
        upstreamModel: mm.upstreamModel ?? mm.id,
        contextWindow: mm.contextWindow ?? 131072,
        quality: mm.quality ?? 3,
        speed: mm.speed ?? 3,
        supportsTools: mm.supportsTools ?? true,
        supportsVision: mm.supportsVision ?? false,
        reasoning: mm.reasoning ?? false,
        tags: mm.tags,
      })),
      ...(c.key ? { key: c.key } : {}),
    });
  }
  return providers;
}

export function resolveTemplates(providers: Provider[], keys: KeyStore): Provider[] {
  return providers
    .map((provider) => {
      if (!provider.baseUrl.includes("{{")) return provider;
      let missing = false;
      const baseUrl = provider.baseUrl.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
        const value = keys.get(name);
        if (!value) {
          missing = true;
          return "";
        }
        return value;
      });
      if (missing) return null;
      return { ...provider, baseUrl };
    })
    .filter((provider): provider is Provider => provider !== null);
}
