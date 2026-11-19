import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { defineTool } from "../types";
import { displayPath, RG_COMMON_ARGS, RG_EXCLUDE_GIT, runRg } from "./ripgrep";

const LIMIT = 100;

// 根据文件路径模式找文件
export const globTool = defineTool({
  name: "glob",
  description: `Find files by glob pattern, e.g. "**/*.ts", "src/**/*.{ts,tsx}" or "*.md" (a pattern without "/" matches at any depth). Returns up to ${LIMIT} paths, most recently modified first. Skips .git and anything in .gitignore.`,
  inputSchema: z.object({
    pattern: z.string().min(1).describe("Glob pattern, relative to path"),
    path: z
      .string()
      .optional()
      .describe("Directory to search (default: working directory)"),
  }),
  isConcurrencySafe: true,
  execute: async ({ pattern, path = "." }, ctx) => {
    const dir = resolve(ctx.cwd, path);
    if (!(await stat(dir).catch(() => null))?.isDirectory())
      throw new Error(`Not a directory: ${dir}`);

    // rg matches globs against the paths it prints, so run it inside `dir`
    // to make the pattern relative to `dir`.
    const { lines, truncated } = await runRg(
      [
        ...RG_COMMON_ARGS,
        "--files", // 只打印会被搜索到的文件路径，不读文件内容。相当于 find
        "--sortr", // 和 modified 一起：按修改时间降序排列。--sort 是升序，--sortr 是倒序，所以最新改过的文件在最前
        "modified",
        "--glob", // 只保留匹配这个 glob 的路径，例如 **/*.ts。模式里没有 / 时，rg 会在任意层级匹配。
        pattern,
        ...RG_EXCLUDE_GIT,
      ],
      { cwd: dir, signal: ctx.signal, limit: LIMIT }
    );
    if (lines.length === 0) return `No files match "${pattern}" in ${dir}.`;
    const paths = lines.map((l) => displayPath(ctx.cwd, resolve(dir, l)));
    if (truncated)
      paths.push(
        `[Showing the ${LIMIT} most recently modified matches. Narrow the pattern or path to see others.]`
      );
    return paths.join("\n");
  },
});
