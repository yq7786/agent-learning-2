import type { ModelMessage, ToolResultPart } from "ai";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const DEFAULT_MAX_RESULT_CHARS = 30_000;

const SPILL_DIR = join(tmpdir(), "superagent", "tool-results");

/**
 * Keeps the head and the tail (the end of a log is usually where the error
 * is) and cuts at line boundaries when one is close enough.
 * 简单的例子：maxChars = 24
    开头粗切: "L1 alpha\nL2 "
    结尾粗切: "olf\nL8 hotel"
  开头里最后一个 \n 在下标 8，8 >= 12 / 2，所以收到 "L1 alpha\n"。
  结尾里第一个 \n 在下标 3，3 <= 12 / 2，所以从下一行开始，留下 "L8 hotel"。
 */
export function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;

  let head = text.slice(0, Math.floor(maxChars / 2));
  let tail = text.slice(text.length - Math.ceil(maxChars / 2));
  // Prefer whole lines, but don't give up more than half of either side for them.
  // 尝试在换行符附近截断，使结果更容易阅读
  const headCut = head.lastIndexOf("\n");
  if (headCut >= head.length / 2) head = head.slice(0, headCut + 1);
  const tailCut = tail.indexOf("\n");
  if (tailCut !== -1 && tailCut <= tail.length / 2)
    tail = tail.slice(tailCut + 1);

  const omitted = text.slice(head.length, text.length - tail.length);
  const lines = omitted.split("\n").length - 1;
  const marker = `... [${omitted.length} chars, ${lines} lines omitted] ...`;
  return `${head.endsWith("\n") ? head : `${head}\n`}${marker}\n${tail}`;
}

/**
 * Over the limit, the full text goes to a file and the model gets a head/tail
 * preview plus the path, so nothing is lost: it can read_file or grep the rest.
 */
export async function limitOutput(
  text: string,
  opts: { maxChars: number; toolName: string; toolCallId: string }
): Promise<string> {
  if (text.length <= opts.maxChars) return text;
  const preview = truncateMiddle(text, opts.maxChars);
  const size = `Output was ${text.length} chars, over the ${opts.maxChars} limit`;
  try {
    const path = await spillToFile(text, opts.toolName, opts.toolCallId);
    return `${preview}\n\n[${size}. Full output saved to ${path}; use read_file with offset/limit, or grep, to see the omitted part.]`;
  } catch {
    return `${preview}\n\n[${size}; the middle was omitted.]`;
  }
}

/** Matches the pointer `limitOutput` leaves behind; group 1 is the path. */
export const SPILL_PATH = /Full output saved to (\S+?);/;

/**
 * Parallel calls can each stay under their own limit and still flood the
 * context together. Shrinks the largest text results of one step, biggest
 * first, until the step fits `budgetChars`. Returns how many were shrunk.
 *
 * Results only reach the model on the next request, so shrinking them before
 * they're appended doesn't touch anything already cached.
 * 
 * 它在整条链路里的位置：
  上下文控制分四层，这一层是第二层，也是最便宜的一层：结果还没进对话、还没发给模型。
  1. 估算 token，决定要不要做事。
  2. 本步工具结果合计超预算，就缩小（就是这个函数）。
  3. 上下文快满时，清掉更早的旧工具结果（microcompact）。
  4. 再满就用模型把旧对话压成摘要

  调用点在 agent 循环里，模型这一步返回之后、写入对话之前：
  usage.record(result.usage);
  await context.limitStepResults(result.responseMessages);
  conversation.append(...result.responseMessages);
  conversation.recordUsage(contextTokens(result.usage));
  conversation.flush();

  DEFAULT_MAX_RESULT_CHARS 是 30_000。
  所以进到 limitStepOutputs 的单条结果，通常已经不超过 3 万字符。
  这里的 budgetChars 是 Math.floor(contextWindow * 0.25 * 3)
  contextWindow 在默认情况下是 128_000，所以 budgetChars 是 96_000

  两道限制回答的是不同的问题：
            单次 limitOutput	        limitStepOutputs
  时机        每个工具刚执行完          这一步全部结果到齐、写入对话前（有的工具是并行执行的）
  看的范围     这一条输出                这一步所有文本结果的总和
  上限        默认 30_000 字符          默认合计 96_000 字符
  缩完预览    大约 30_000               大约 2_000
  典型触发    一条 bash 打出几万行日志   好几条都合法地停在 3 万，加起来十几万

  并行工具各自都没破 3 万，合计仍然可以一次塞进十几万字符。这一步就是专门处理这种情况的
 */
export async function limitStepOutputs(
  messages: ModelMessage[],
  budgetChars: number,
  previewChars = 2_000
): Promise<number> {
  const parts: (ToolResultPart & { output: { type: "text" } })[] = [];
  for (const m of messages) {
    if (m.role !== "tool") continue;
    // 一次并行调用时，content 里可以有多个 tool-result
    // 只收 output.type === "text" 的。error-text、图片之类不参与合计，也不会被改
    // json 和 content 不在我们的项目里，所以不用考虑，
    // 因为 ToolDefinition.execute 的返回类型是 Promise<string>
    // 而且我们现在在的 tool 返回也都是 string，可能在加了 mcp 后需要修改
    // microcompact 也因此明确不清理 content：read_file、bash、grep 这些可清理工具只产出 text 或（在别的设计里）json，
    // 而 content 里的字节换掉就找不回来
    // error-text 同样是字符串，也没被收进来。工具失败和中断补上的结果通常很短，留着是为了让模型看见失败原因。后面的 microcompact 同样跳过错误，避免模型把失败忘掉再重试一次
    for (const p of m.content)
      if (p.type === "tool-result" && p.output.type === "text")
        parts.push(p as (typeof parts)[number]);
  }
  let total = parts.reduce((n, p) => n + p.output.value.length, 0);
  if (total <= budgetChars) return 0;

  let shrunk = 0;
  // 从长到短排序，先缩大的
  parts.sort((a, b) => b.output.value.length - a.output.value.length);

  for (const p of parts) {
    const text = p.output.value;
    /**text.length <= previewChars： 数组已经按长度从大到小排过，一旦当前这条不超过 2_000 字符，
    * 后面每一条也都不超过。再缩下去省不了字符，因为
    * 小于等于预览长度，limitOutput 和 truncateMiddle 都会原样返回
    
    * 这个条件会真正生效的情况，是大结果都砍完了，合计却还超预算。例如预算 96_000、预览 2_000：

    10 条各 40_000 字符
    80 条各 1_500 字符
    合计 520_000

    10 条长的都压到大约 2_200 之后，合计大约还剩 142_000，仍然大于 96_000
    下一条是 1_500，text.length <= previewChars 成立，循环停。这 80 条短输出保持全文。返回值是 10
    */
    if (total <= budgetChars || text.length <= previewChars) break;
    // Already spilled: the pointer sits at the end, which the tail keeps.
    const smaller = SPILL_PATH.test(text)
      ? truncateMiddle(text, previewChars)
      : // 还没落过盘的全文，走 limitOutput。落过盘的直接 truncateMiddle
        await limitOutput(text, {
          maxChars: previewChars,
          toolName: p.toolName,
          toolCallId: p.toolCallId,
        });
    p.output = { type: "text", value: smaller };
    total -= text.length - smaller.length;
    shrunk++;
  }
  return shrunk;
}

async function spillToFile(
  text: string,
  toolName: string,
  toolCallId: string
): Promise<string> {
  await mkdir(SPILL_DIR, { recursive: true });
  const id = `${toolName}-${toolCallId}`.replace(/[^\w.-]/g, "_");
  const path = join(SPILL_DIR, `${id}.txt`);
  await writeFile(path, text, "utf8");
  return path;
}
