import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { defineTool } from "../types";
import { displayPath, RG_COMMON_ARGS, RG_EXCLUDE_GIT, runRg } from "./ripgrep";

const LIMIT = 100;

export const globTool = defineTool({
  name: "glob",
  description: `Find files by glob pattern, e.g. "**/*.ts", "src/**/*.{ts,tsx}" or "*.md" (a pattern without "/" matches at any depth). Returns up to ${LIMIT} paths, most recently modified first. Skips .git and anything in .gitignore.`,
  inputSchema: z.object({
    pattern: z.string().min(1).describe("Glob pattern, relative to path"),
    path: z.string().optional().describe("Directory to search (default: working directory)"),
  }),
  isConcurrencySafe: true,
  execute: async ({ pattern, path = "." }, ctx) => {
    const dir = resolve(ctx.cwd, path);
    if (!(await stat(dir).catch(() => null))?.isDirectory())
      throw new Error(`Not a directory: ${dir}`);

    // rg matches globs against the paths it prints, so run it inside `dir`
    // to make the pattern relative to `dir`.
    const { lines, truncated } = await runRg(
      [...RG_COMMON_ARGS, "--files", "--sortr", "modified", "--glob", pattern, ...RG_EXCLUDE_GIT],
      { cwd: dir, signal: ctx.signal, limit: LIMIT }
    );
    if (lines.length === 0) return `No files match "${pattern}" in ${dir}.`;
    const paths = lines.map((l) => displayPath(ctx.cwd, resolve(dir, l)));
    if (truncated)
      paths.push(`[Showing the ${LIMIT} most recently modified matches. Narrow the pattern or path to see others.]`);
    return paths.join("\n");
  },
});
