import { spawn } from "node:child_process";
import { watch } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = resolve(root, "src");
const entry = resolve(root, "src/index.ts");

let child = null;
let pendingRestart = false;
let timer = null;

function start() {
  if (child) return;
  console.log("\n[dev] starting uhuru...");
  child = spawn(process.execPath, ["--import", "tsx", entry], {
    stdio: "inherit",
    cwd: root,
  });
  child.on("exit", (code) => {
    child = null;
    if (!pendingRestart) {
      console.log("[dev] app exited. watching for changes (Ctrl+C to quit).");
      return;
    }
    pendingRestart = false;
    start();
  });
}

function restart(reason) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    if (!child) {
      start();
      return;
    }
    console.log(`[dev] change detected (${reason}), restarting...`);
    pendingRestart = true;
    child.kill("SIGTERM");
  }, 150);
}

start();

try {
  const watcher = watch(srcDir, { recursive: true }, (_event, filename) => {
    if (!filename) return;
    if (filename.endsWith(".ts") || filename.endsWith(".tsx")) {
      restart(filename);
    }
  });
  watcher.on("error", (err) => console.error("[dev] watcher error:", err));
} catch (err) {
  console.error("[dev] failed to watch src/:", err);
}

process.on("SIGINT", () => {
  if (child) child.kill("SIGINT");
  process.exit(0);
});
process.on("SIGTERM", () => {
  if (child) child.kill("SIGTERM");
  process.exit(0);
});