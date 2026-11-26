import type { ToolResultPart } from "ai";
import type { Entry } from "../session/conversation";
import { SPILL_PATH } from "../tools/truncate";
import { toolOutputText } from "./tokens";

/**
 * Tools whose output can be fetched again. edit/write results are short
 * confirmations and update_plan results are the plan itself, so those stay.
 * 这些工具通常可以通过再次执行获取内容, 所以可以清除
 * 例如 edit_file、write_file 的结果可能携带重要的修改确认，因此它们不可清理
 */
export const CLEARABLE_TOOLS = new Set([
  "read_file",
  "bash",
  "grep",
  "glob",
  "web_fetch",
  "web_search",
]);

export const CLEARED_PREFIX = "[Cleared to save context]";
/** Clearing something this short saves little and loses information. */
const MIN_CLEAR_CHARS = 500;

interface ResultRef {
  part: ToolResultPart;
  text: string;
  input: unknown;
}

/**
 * Old tool results that may be shrunk, oldest first. The newest `keepRecent`
 * results are never candidates (the model is usually still working with them)
 * and neither are errors, which keep the model from repeating a mistake.
 * 挑出可以换掉的结果
 */
function candidates(entries: Entry[], keepRecent: number): ResultRef[] {
  const inputs = new Map<string, unknown>();
  const refs: ResultRef[] = [];
  // 遇到 assistant 里的 tool-call 就记下参数；
  // 遇到 tool 消息里的 tool-result 就做成一条 ResultRef。
  for (const { message } of entries) {
    if (message.role === "assistant" && typeof message.content !== "string")
      for (const p of message.content)
        if (p.type === "tool-call") inputs.set(p.toolCallId, p.input);
    if (message.role === "tool")
      for (const part of message.content)
        if (part.type === "tool-result")
          refs.push({
            part,
            text: toolOutputText(part.output),
            input: inputs.get(part.toolCallId),
          });
  }
  return refs.slice(0, Math.max(0, refs.length - keepRecent)).filter(
    (r) =>
      CLEARABLE_TOOLS.has(r.part.toolName) &&
      // 不清除 type = content，因为read_file、bash、grep 等可清理工具返回的都是 text 或 json，没有地方产出 type: "content"
      // 所以这和项目的 tools 是相关的
      // content 的载荷是一个数组，其中可能包含图片、文件字节和供应商文件引用，换掉之后这些东西就没了
      // toolOutputText 在估算 content 时会把非文本部分收成一个标签
      (r.part.output.type === "text" || r.part.output.type === "json") &&
      r.text.length >= MIN_CLEAR_CHARS &&
      !r.text.startsWith(CLEARED_PREFIX)
  );
}

/** The placeholder says how to get the content back, so clearing loses nothing for good.
 * 把一条结果换成「怎么拿回来」：
 * 超长输出在进上下文之前，全文已经写到临时文件，模型看到的文本里会有一句 Full output saved to /tmp/...;。SPILL_PATH 就是抓这个路径的正则，[1] 是捕获到的路径。
 * 没有这个路径时，从调用参数里按 path、url、command、pattern、query 的顺序找第一个字符串。
 * read_file 用到 path，web_fetch 用到 url，
 * bash 用到 command，grep 用到 pattern，
 * web_search 用到 query。找到的字符串最多取 200 字，再用 JSON.stringify 包上引号
 *
 * 所以这和项目的 tools 是相关的
 *
 * 例子：
 * ```
 * [Cleared to save context]
 * Old read_file result (30000 chars) removed.
 * Run read_file on "src/agent.ts" again
 * if you need it.
 * ```
 */
function clear(ref: ResultRef) {
  const spilled = ref.text.match(SPILL_PATH)?.[1];
  const input = (ref.input ?? {}) as Record<string, unknown>;
  const target = [
    input.path,
    input.url,
    input.command,
    input.pattern,
    input.query,
  ].find((v) => typeof v === "string") as string | undefined;
  const how = spilled
    ? `The full output is still saved at ${spilled}.`
    : target
    ? `Run ${ref.part.toolName} on ${JSON.stringify(
        target.slice(0, 200)
      )} again if you need it.`
    : `Run ${ref.part.toolName} again if you need it.`;
  ref.part.output = {
    type: "text",
    value: `${CLEARED_PREFIX} Old ${ref.part.toolName} result (${ref.text.length} chars) removed. ${how}`,
  };
}

/**
 * Microcompact: clears every old clearable result at once, no LLM involved.
 * The cheap first resort when the context gets full.
 */
export function microcompact(
  entries: Entry[],
  keepRecent = 5
): { cleared: number; files: string[] } {
  const refs = candidates(entries, keepRecent);
  for (const ref of refs) clear(ref);
  // files 只含被换掉的 read_file 路径。manager 把这个数组交给 onFilesDropped，最终进 FileTracker.forget：这些文件从「模型已经读过」的记录里删掉，
  // 并记入 dropped。之后模型若直接改这些文件，会收到「先前的读取已经为了省上下文被删掉，先再读一次」。
  return { cleared: refs.length, files: readPaths(refs) };
}

/** Files whose read_file content was among `refs`.
 * 传入的 refs 已经是 candidates 筛过、并且刚刚被 clear 掉的那一批。
 */
function readPaths(refs: ResultRef[]): string[] {
  const paths = refs.flatMap((r) => {
    const path = (r.input as { path?: unknown } | undefined)?.path;
    return r.part.toolName === "read_file" && typeof path === "string"
      ? [path]
      : [];
  });
  return [...new Set(paths)];
}
