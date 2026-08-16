import { exec } from "node:child_process";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export interface PermissionRequest {
  id: string;
  tool: string;
  path?: string;
  detail: string;
}

export type PermissionGate = (req: PermissionRequest) => Promise<boolean>;

export function resolvePath(root: string, p: string): { abs: string; inside: boolean } {
  const abs = isAbsolute(p) ? p : resolve(root, p);
  const rel = relative(root, abs);
  const inside = rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  return { abs, inside };
}

const DANGEROUS = [
  /\bsudo\b/,
  /\brm\s+-rf?\s+(\/|~)/,
  /\bmkfs/,
  /\bdd\s+if=/,
  /\bshutdown\b/,
  /\breboot\b/,
  />\s*\/etc\//,
  /\bchmod\s+-R\s+\//,
  /\bpasswd\b/,
  /\buseradd\b/,
  /\bgit\s+push\b/,
  /curl|wget/i,
];

export function isDangerousCommand(cmd: string): boolean {
  return DANGEROUS.some((re) => re.test(cmd));
}

export function permissionNeeded(
  tool: string,
  args: Record<string, unknown>,
  root: string,
): { needed: boolean; detail: string } {
  if (tool === "run_command") {
    const cmd = String(args.command ?? "");
    if (isDangerousCommand(cmd)) {
      return { needed: true, detail: `run command: ${cmd.slice(0, 140)}` };
    }
    return { needed: false, detail: "" };
  }
  if (tool === "read_file" || tool === "write_file" || tool === "list_dir") {
    const p = String(args.path ?? "");
    const { inside } = resolvePath(root, p);
    if (!inside) return { needed: true, detail: `${tool} ${p} - outside the project folder` };
  }
  return { needed: false, detail: "" };
}

const MAX_READ = 40_000;
const MAX_OUTPUT = 8_000;

function clip(text: string, max = MAX_OUTPUT): string {
  return text.length > max ? `${text.slice(0, max)}\n… (truncated ${text.length - max} chars)` : text;
}

export interface ToolResult {
  ok: boolean;
  output: string;
}

let permCounter = 0;

export async function executeTool(
  tool: string,
  args: Record<string, unknown>,
  root: string,
  gate: PermissionGate,
): Promise<ToolResult> {
  const ask = async (detail: string, pathArg?: string): Promise<boolean> =>
    gate({
      id: `perm-${Date.now()}-${permCounter++}`,
      tool,
      path: pathArg,
      detail,
    });

  try {
    switch (tool) {
      case "read_file": {
        const p = String(args.path ?? "");
        const { abs, inside } = resolvePath(root, p);
        if (!inside && !(await ask(`read ${p} - outside the project folder`))) {
          return { ok: false, output: "permission denied by user" };
        }
        const content = await readFile(abs, "utf8");
        return { ok: true, output: clip(content, MAX_READ) };
      }
      case "write_file": {
        const p = String(args.path ?? "");
        const content = String(args.content ?? "");
        const { abs, inside } = resolvePath(root, p);
        if (!inside && !(await ask(`write ${p} - outside the project folder`))) {
          return { ok: false, output: "permission denied by user" };
        }
        await mkdir(dirname(abs), { recursive: true });
        await writeFile(abs, content, "utf8");
        return { ok: true, output: `wrote ${abs} (${content.length} chars)` };
      }
      case "list_dir": {
        const p = String(args.path ?? ".");
        const { abs, inside } = resolvePath(root, p);
        if (!inside && !(await ask(`list ${p} - outside the project folder`))) {
          return { ok: false, output: "permission denied by user" };
        }
        const entries = await readdir(abs, { withFileTypes: true });
        const lines: string[] = [];
        for (const entry of entries) {
          let size = "";
          if (entry.isFile()) {
            try {
              size = String((await stat(join(abs, entry.name))).size);
            } catch {
              void 0;
            }
          }
          lines.push(`${entry.isDirectory() ? "dir " : "file"} ${entry.name}${size ? ` (${size} B)` : ""}`);
        }
        return { ok: true, output: lines.length ? lines.join("\n") : "(empty)" };
      }
      case "run_command": {
        const cmd = String(args.command ?? "");
        if (isDangerousCommand(cmd) && !(await ask(`run command: ${cmd.slice(0, 140)}`))) {
          return { ok: false, output: "permission denied by user" };
        }
        const out = await new Promise<{ code: number | null; stdout: string; stderr: string }>((done) => {
          exec(cmd, { cwd: root, timeout: 60_000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
            done({
              code: err ? ((err as { code?: number }).code ?? 1) : 0,
              stdout,
              stderr,
            });
          });
        });
        const parts: string[] = [];
        if (out.stdout.trim()) parts.push(`[stdout]\n${clip(out.stdout)}`);
        if (out.stderr.trim()) parts.push(`[stderr]\n${clip(out.stderr)}`);
        parts.push(`exit code ${out.code}`);
        return { ok: out.code === 0, output: parts.join("\n") };
      }
      default:
        return { ok: false, output: `unknown tool: ${tool}` };
    }
  } catch (err) {
    return { ok: false, output: `error: ${err instanceof Error ? err.message : String(err)}` };
  }
}