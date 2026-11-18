import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { defineTool } from "../types";

const DEFAULT_LIMIT = 2000;
const MAX_LINE_CHARS = 2000;
const MAX_OUTPUT_CHARS = 50_000;

export const readFileTool = defineTool({
  name: "read_file",
  description: `Read a text file. Each line is prefixed with its line number and a tab, like \`cat -n\`; the prefix is not part of the file, so never copy it into edit_file. Returns up to ${DEFAULT_LIMIT} lines by default; for longer files, page with offset and limit. Lines over ${MAX_LINE_CHARS} characters are clipped. You must read a file before editing or overwriting it.`,
  inputSchema: z.object({
    path: z.string().describe("Absolute path, or relative to the working directory"),
    offset: z.number().int().min(1).optional().describe("1-based line to start from"),
    limit: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(`Maximum number of lines (default ${DEFAULT_LIMIT})`),
  }),
  isConcurrencySafe: true,
  // Pages its own output; spilling a read to a file that must then be read would go in circles.
  maxResultChars: Infinity,
  execute: async ({ path, offset = 1, limit = DEFAULT_LIMIT }, ctx) => {
    const abs = resolve(ctx.cwd, path);
    const info = await stat(abs).catch(() => null);
    if (!info) throw new Error(`File not found: ${abs}`);
    if (info.isDirectory())
      throw new Error(`${abs} is a directory. Use glob to list its files.`);

    const bytes = await readFile(abs);
    if (bytes.subarray(0, 8192).includes(0))
      throw new Error(`${abs} looks like a binary file; read_file only shows text.`);
    await ctx.session.files.markSeen(abs);

    const text = bytes.toString("utf8");
    if (text.length === 0) return "(empty file)";
    const lines = text.split("\n");
    if (text.endsWith("\n")) lines.pop();
    if (offset > lines.length)
      throw new Error(`offset ${offset} is past the end of the file (${lines.length} lines).`);

    const out: string[] = [];
    let chars = 0;
    let last = offset - 1;
    const stop = Math.min(lines.length, offset - 1 + limit);
    for (let i = offset - 1; i < stop; i++) {
      const line = numberLine(i + 1, clipLine(lines[i]!));
      if (out.length > 0 && chars + line.length > MAX_OUTPUT_CHARS) break;
      out.push(line);
      chars += line.length + 1;
      last = i + 1;
    }
    if (last < lines.length)
      out.push(
        `\n[Showing lines ${offset}-${last} of ${lines.length}. Use offset=${last + 1} to read more.]`
      );
    return out.join("\n");
  },
});

export function numberLine(lineNumber: number, line: string): string {
  return `${String(lineNumber).padStart(6)}\t${line}`;
}

function clipLine(line: string): string {
  return line.length > MAX_LINE_CHARS
    ? `${line.slice(0, MAX_LINE_CHARS)}… [line clipped]`
    : line;
}
