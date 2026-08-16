import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const DIR_NAME = "uhuru";
const LEGACY_DIR_NAME = "libreharness";

function baseDir(): string {
  return process.env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share");
}

export function dataDir(): string {
  const dir = join(baseDir(), DIR_NAME);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function migrateLegacyData(): void {
  try {
    const legacy = join(baseDir(), LEGACY_DIR_NAME);
    if (!existsSync(legacy)) return;
    const current = join(baseDir(), DIR_NAME);
    mkdirSync(current, { recursive: true });
    for (const file of ["session.json", "history.json"]) {
      const from = join(legacy, file);
      const to = join(current, file);
      if (existsSync(from) && !existsSync(to)) {
        renameSync(from, to);
        console.log(`[uhuru] migrated ${file} from legacy data dir`);
      }
    }
    try {
      rmdirSync(legacy);
    } catch {
      void 0;
    }
  } catch (err) {
    console.warn(`warn: could not migrate legacy data: ${String(err)}`);
  }
}

export function loadJSON<T>(name: string): T | null {
  try {
    const path = join(dataDir(), name);
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

export function saveJSON(name: string, data: unknown): void {
  try {
    const path = join(dataDir(), name);
    writeFileSync(path, JSON.stringify(data, null, 2));
  } catch (err) {
    console.warn(`warn: could not save ${name}: ${String(err)}`);
  }
}

export interface Debounced {
  run: () => void;
  flush: () => void;
}

export function debounced(fn: () => void, ms = 250): Debounced {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    run: () => {
      clearTimeout(timer);
      timer = setTimeout(fn, ms);
    },
    flush: () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
        fn();
      }
    },
  };
}