import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { defineTool } from "../types";

const DEFAULT_LIMIT = 2000;
const MAX_LINE_CHARS = 2000;
const MAX_OUTPUT_CHARS = 50_000;

/* 普通工具使用 truncate.ts 统一限制。
read_file 使用自己专门设计的分页方式。
因为 maxResultChars: Infinity，而且因为 read_file 自己已经实现了按行分页、单行截断和单次输出大小限制
*/
export const readFileTool = defineTool({
  name: "read_file",
  description: `Read a text file. Each line is prefixed with its line number and a tab, like \`cat -n\`; the prefix is not part of the file, so never copy it into edit_file. Returns up to ${DEFAULT_LIMIT} lines by default; for longer files, page with offset and limit. Lines over ${MAX_LINE_CHARS} characters are clipped. You must read a file before editing or overwriting it.`,
  inputSchema: z.object({
    path: z
      .string()
      .describe("Absolute path, or relative to the working directory"),
    // 从第几行开始读
    offset: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe("1-based line to start from"),
    // 读多少行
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
    // 把相对路径转换为绝对路径
    const abs = resolve(ctx.cwd, path);
    // 检查文件是否存在  .catch(() => null) 表示读取元数据失败时返回 null, 也意味着文件不存在
    const info = await stat(abs).catch(() => null);
    if (!info) throw new Error(`File not found: ${abs}`);
    if (info.isDirectory())
      // 工具返回的错误不只是说失败，还告诉模型下一步可以怎么做
      throw new Error(`${abs} is a directory. Use glob to list its files.`);

    // readFile(abs) 在没有指定文本编码时，返回的是一个 Buffer
    // Buffer 可以理解成一块存放二进制数据的内存
    const bytes = await readFile(abs);
    // 是否包含空字节，如果包含，就把文件视为疑似二进制文件并拒绝按文本读取。
    // 这只是一个简单的启发式检测，不是完整、准确的二进制文件识别算法。
    if (bytes.subarray(0, 8192).includes(0))
      throw new Error(
        `${abs} looks like a binary file; read_file only shows text.`
      );
    await ctx.session.files.markSeen(abs);

    const text = bytes.toString("utf8");
    if (text.length === 0) return "(empty file)";
    const lines = text.split("\n");
    if (text.endsWith("\n")) lines.pop(); // 如果文件最后一行是空行，就删除最后一行
    if (offset > lines.length)
      throw new Error(
        `offset ${offset} is past the end of the file (${lines.length} lines).`
      );

    const out: string[] = [];
    let chars = 0; // 记录已经准备输出多少字符
    let last = offset - 1; // 记录最后成功加入输出的文件行号，每次读取都更新
    const stop = Math.min(lines.length, offset - 1 + limit);
    for (let i = offset - 1; i < stop; i++) {
      const line = numberLine(i + 1, clipLine(lines[i]!));
      if (out.length > 0 && chars + line.length > MAX_OUTPUT_CHARS) break;
      out.push(line);
      chars += line.length + 1;
      last = i + 1;
    }
    // 如果还有未读取的行，就输出提示信息
    // 比如：[Showing lines 2-4 of 100. Use offset=5 to read more.]
    if (last < lines.length)
      out.push(
        `\n[Showing lines ${offset}-${last} of ${lines.length}. Use offset=${
          last + 1
        } to read more.]`
      );
    return out.join("\n");
  },
});

// 给每一行加行号
export function numberLine(lineNumber: number, line: string): string {
  // 将字符串左侧填充到至少 6 个字符宽度，默认用空格填充
  // "1".padStart(6)    // "     1"
  // "25".padStart(6)   // "    25"
  // \t 代表一个 Tab 制表符
  return `${String(lineNumber).padStart(6)}\t${line}`;
}

// 截断太长的行
function clipLine(line: string): string {
  return line.length > MAX_LINE_CHARS
    ? `${line.slice(0, MAX_LINE_CHARS)}… [line clipped]`
    : line;
}
