import { spawn } from "node:child_process";
import { relative, resolve } from "node:path";

let rgPathPromise: Promise<string> | undefined;

/**
 * The rg bundled through npm (pinned version, known flags), else whatever is
 * on PATH. Imported lazily: @vscode/ripgrep throws at import time on a
 * platform without a prebuilt binary, and that must not take the agent down.
 */
function rgPath(): Promise<string> {
  return (rgPathPromise ??= (async () => {
    try {
      return (await import("@vscode/ripgrep")).rgPath;
    } catch {
      const system = Bun.which("rg");
      if (system) return system;
      throw new Error(
        "ripgrep (rg) is not available. Run `bun install`, or install it (e.g. `brew install ripgrep`)."
      );
    }
  })());
}

/** Excludes .git even with --hidden. Put last: later globs take precedence. */
export const RG_COMMON_ARGS = ["--hidden", "--color", "never"];
export const RG_EXCLUDE_GIT = ["--glob", "!.git"];

/**
 * Runs rg and collects stdout lines, stopping (and killing rg) after `limit`.
 * Exit code 1 means "no matches"; 2 with output means some files couldn't be read.
 */
export async function runRg(
  args: string[],
  opts: { cwd: string; signal: AbortSignal; limit: number }
): Promise<{ lines: string[]; truncated: boolean }> {
  const rg = await rgPath();
  return new Promise((resolvePromise, reject) => {
    const child = spawn(rg, args, {
      cwd: opts.cwd,
      signal: opts.signal,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const lines: string[] = [];
    let partial = "";
    let stderr = "";
    let truncated = false;

    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (truncated) return;
      const parts = (partial + chunk).split("\n");
      partial = parts.pop()!;
      for (const line of parts) {
        if (lines.length === opts.limit) {
          truncated = true;
          child.kill();
          return;
        }
        lines.push(line);
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (!truncated && partial) {
        if (lines.length < opts.limit) lines.push(partial);
        else truncated = true;
      }
      if (truncated || code === 0 || code === 1 || (code === 2 && lines.length > 0))
        resolvePromise({ lines, truncated });
      else reject(new Error(`rg failed (exit ${code}): ${stderr.trim()}`));
    });
  });
}

/** Relative to cwd when inside it, absolute otherwise. */
export function displayPath(cwd: string, path: string): string {
  const rel = relative(cwd, resolve(cwd, path));
  return rel.startsWith("..") ? resolve(cwd, path) : rel;
}
