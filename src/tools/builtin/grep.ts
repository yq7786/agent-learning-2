import { z } from "zod";
import { defineTool } from "../types";
import { displayPath, RG_COMMON_ARGS, RG_EXCLUDE_GIT, runRg } from "./ripgrep";

const DEFAULT_HEAD_LIMIT = 100;
const MAX_COLUMNS = 500;

export const grepTool = defineTool({
  name: "grep",
  description: `Search file contents with a regular expression (ripgrep, Rust regex syntax). Skips .git and anything in .gitignore. Output modes: "content" (default) prints matching lines as path:line:text; "files_with_matches" prints only file paths, most recently modified first; "count" prints path:count. Output stops after head_limit lines (default ${DEFAULT_HEAD_LIMIT}); lines over ${MAX_COLUMNS} characters are shortened.`,
  inputSchema: z.object({
    pattern: z.string().min(1).describe("Regular expression to search for"),
    path: z.string().optional().describe("File or directory to search (default: working directory)"),
    glob: z
      .string()
      .optional()
      .describe('Only search files matching this glob, e.g. "*.ts" or "src/**/*.{ts,tsx}"'),
    output_mode: z.enum(["content", "files_with_matches", "count"]).optional(),
    ignore_case: z.boolean().optional(),
    context: z
      .number()
      .int()
      .min(0)
      .max(10)
      .optional()
      .describe("Lines of context before and after each match (content mode)"),
    head_limit: z.number().int().min(1).optional().describe("Maximum lines of output"),
  }),
  isConcurrencySafe: true,
  execute: async (input, ctx) => {
    const {
      pattern,
      path = ".",
      glob,
      output_mode = "content",
      ignore_case = false,
      context,
      head_limit = DEFAULT_HEAD_LIMIT,
    } = input;

    // Sorted output keeps the same call returning the same text, which loop
    // detection relies on; rg's default parallel order varies between runs.
    const args = [...RG_COMMON_ARGS, "--with-filename"];
    if (output_mode === "files_with_matches") args.push("--files-with-matches", "--sortr", "modified");
    else if (output_mode === "count") args.push("--count", "--sort", "path");
    else {
      args.push("--line-number", "--sort", "path");
      args.push("--max-columns", String(MAX_COLUMNS), "--max-columns-preview");
      if (context) args.push("--context", String(context));
    }
    if (ignore_case) args.push("--ignore-case");
    if (glob) args.push("--glob", glob);
    args.push(...RG_EXCLUDE_GIT, "--regexp", pattern);
    // rg prints paths the way they were passed ("./src/x" for "."), so pass
    // the cwd-relative form, or nothing for the cwd itself.
    const target = displayPath(ctx.cwd, path);
    if (target) args.push("--", target);

    const { lines, truncated } = await runRg(args, {
      cwd: ctx.cwd,
      signal: ctx.signal,
      limit: head_limit,
    });
    if (lines.length === 0) return `No matches for /${pattern}/ in ${target || "."}.`;
    if (truncated)
      lines.push(`[Output stopped at head_limit=${head_limit} lines. Narrow the pattern, path or glob, or raise head_limit.]`);
    return lines.join("\n");
  },
});
