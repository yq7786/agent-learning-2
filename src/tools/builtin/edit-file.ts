import { readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { defineTool } from "../types";
import { numberLine } from "./read-file";

const SNIPPET_CONTEXT = 3;
const SNIPPET_MAX_LINES = 30;

// 这个工具用于部分修改，而不是重写整个文件
export const editFileTool = defineTool({
  name: "edit_file",
  description:
    "Replace an exact string in a file. old_string must match the file exactly, including whitespace and indentation (without read_file's line-number prefixes), and must occur exactly once unless replace_all is set; include enough surrounding lines to make it unique. Read the file first. Returns the edited region so you can check the result.",
  inputSchema: z.object({
    path: z
      .string()
      .describe("Absolute path, or relative to the working directory"),
    old_string: z.string().describe("Exact text to replace"),
    new_string: z.string().describe("Text to put in its place"),
    replace_all: z
      .boolean()
      .optional()
      .describe("Replace every occurrence instead of requiring a unique match"),
  }),
  execute: async (
    { path, old_string, new_string, replace_all = false },
    ctx
  ) => {
    const abs = resolve(ctx.cwd, path);
    if (!(await stat(abs).catch(() => null)))
      throw new Error(
        `File not found: ${abs}. Use write_file to create a new file.`
      );
    await ctx.session.files.assertFresh(abs);
    if (old_string === "")
      throw new Error(
        "old_string is empty. Use write_file to create or overwrite a whole file."
      );
    if (old_string === new_string)
      throw new Error(
        "old_string and new_string are identical; nothing would change."
      );

    const content = await readFile(abs, "utf8");
    /* 假设：
      content = "hello world hello";
      old_string = "hello";
      那么：
      parts = ["", " world ", ""];
      count = 2; // 出现 2 次

      所以 parts.length - 1 = 0 就说明 old_string 没有
    */
    const parts = content.split(old_string);
    const count = parts.length - 1;
    if (count === 0)
      throw new Error(
        `old_string was not found in ${abs}. It must match exactly, including whitespace; read the file again if unsure.`
      );
    if (count > 1 && !replace_all)
      throw new Error(
        `old_string occurs ${count} times in ${abs}. Include more surrounding lines to make it unique, or set replace_all.`
      );

    // Not String.replace: it would expand `$&`, `$1`, ... inside new_string.
    // 不用 String.replace 是因为会有特殊的替换符号
    const at = content.indexOf(old_string); // 找到第一次出现的位置
    const updated = replace_all
      ? parts.join(new_string)
      : content.slice(0, at) +
        new_string +
        content.slice(at + old_string.length);
    await writeFile(abs, updated, "utf8");
    await ctx.session.files.markSeen(abs);

    const summary = replace_all ? `${count} occurrences` : "1 occurrence";
    return `Edited ${abs} (${summary}).\n${snippet(updated, at, new_string)}`;
  },
});

/** The first edited region with a few lines of context, numbered like read_file. */
function snippet(content: string, at: number, inserted: string): string {
  const lines = content.split("\n");
  const firstLine = content.slice(0, at).split("\n").length;
  const lastLine = firstLine + inserted.split("\n").length - 1;
  const start = Math.max(1, firstLine - SNIPPET_CONTEXT);
  const end = Math.min(
    lines.length,
    lastLine + SNIPPET_CONTEXT,
    start + SNIPPET_MAX_LINES - 1
  );
  const out: string[] = [];
  for (let n = start; n <= end; n++) out.push(numberLine(n, lines[n - 1]!));
  return out.join("\n");
}
