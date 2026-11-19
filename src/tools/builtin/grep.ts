import { z } from "zod";
import { defineTool } from "../types";
import { displayPath, RG_COMMON_ARGS, RG_EXCLUDE_GIT, runRg } from "./ripgrep";

const DEFAULT_HEAD_LIMIT = 100; // Maximum lines of output
const MAX_COLUMNS = 500; // 防止单行内容过长

/** 根据内容搜索文件
 *  content：返回有路径、行号和匹配行内容。比如根据 runTool 搜索：
 *  - src/tools/execute.ts:29:export async function runTool(
 *  - src/tools/registry.ts:2:import { runTool } from "./execute";
 *  - src/tools/registry.ts:98:runTool(t, input, ...)
 *
 *  files_with_matches：只返回文件路径： src/tools/execute.ts
 *
 *  count：返统计每个文件有多少行匹配搜索条件：src/tools/execute.ts:1
 */
export const grepTool = defineTool({
  name: "grep",
  description: `Search file contents with a regular expression (ripgrep, Rust regex syntax). Skips .git and anything in .gitignore. Output modes: "content" (default) prints matching lines as path:line:text; "files_with_matches" prints only file paths, most recently modified first; "count" prints path:count. Output stops after head_limit lines (default ${DEFAULT_HEAD_LIMIT}); lines over ${MAX_COLUMNS} characters are shortened.`,
  inputSchema: z.object({
    pattern: z.string().min(1).describe("Regular expression to search for"),
    path: z
      .string()
      .optional()
      .describe("File or directory to search (default: working directory)"),
    //glob 进一步限定文件类型
    glob: z
      .string()
      .optional()
      .describe(
        'Only search files matching this glob, e.g. "*.ts" or "src/**/*.{ts,tsx}"'
      ),
    output_mode: z.enum(["content", "files_with_matches", "count"]).optional(),
    ignore_case: z.boolean().optional(),
    // 显示匹配行前后多少行
    context: z
      .number()
      .int()
      .min(0)
      .max(10)
      .optional()
      .describe("Lines of context before and after each match (content mode)"),
    head_limit: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe("Maximum lines of output"),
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
    // 对搜索结果进行排序，可以让相同的调用尽可能返回相同的文本。因为这样会方便我们的 loop detection 进行 hash
    const args = [...RG_COMMON_ARGS, "--with-filename"];
    if (output_mode === "files_with_matches")
      args.push("--files-with-matches", "--sortr", "modified");
    // -count 统计每个文件中有多少行符合条件，然后按照 path 排序
    else if (output_mode === "count") args.push("--count", "--sort", "path");
    else {
      // --line-number 输出匹配行的行号
      args.push("--line-number", "--sort", "path");
      // --max-columns 限制输出列数，防止单行内容过长
      // --max-columns-preview 在单行内容过长时，只输出前 MAX_COLUMNS 个字符
      args.push("--max-columns", String(MAX_COLUMNS), "--max-columns-preview");
      // --context 输出匹配行 前 后 多少行
      if (context) args.push("--context", String(context));
    }
    if (ignore_case) args.push("--ignore-case");
    if (glob) args.push("--glob", glob);
    // 显式使用 --regexp 有一个好处：
    // 假设用户搜索以 - 开头的内容：pattern = "--help"; 如果没有 --regexp，则会被误解为 rg 的命令行参数
    args.push(...RG_EXCLUDE_GIT, "--regexp", pattern);
    const target = displayPath(ctx.cwd, path);
    // -- 表示命令行选项结束，后面的内容应当作为位置参数处理
    if (target) args.push("--", target);

    const { lines, truncated } = await runRg(args, {
      cwd: ctx.cwd,
      signal: ctx.signal,
      limit: head_limit,
    });
    if (lines.length === 0)
      return `No matches for /${pattern}/ in ${target || "."}.`;
    if (truncated)
      lines.push(
        `[Output stopped at head_limit=${head_limit} lines. Narrow the pattern, path or glob, or raise head_limit.]`
      );
    return lines.join("\n");
  },
});
