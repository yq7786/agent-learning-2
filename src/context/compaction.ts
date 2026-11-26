import { APICallError, type LanguageModelUsage, type ModelMessage } from "ai";
import { causeChain } from "../agent/retry";
import type { CompactionDetails } from "../session/store";
import { truncateMiddle } from "../tools/truncate";
import {
  estimateMessageTokens,
  estimateTextTokens,
  toolOutputText,
} from "./tokens";

// [_ ] 同时接受 context_length 和 context length
const OVERFLOW_PATTERN =
  /context[_ ]length|maximum context|context window|prompt is too long|too many tokens|reduce the length/i;

// 命中之后，runAgent 调用 compact("overflow")
export function isContextOverflowError(error: unknown): boolean {
  for (const e of causeChain(error)) {
    if (!APICallError.isInstance(e)) continue;
    // HTTP 413 表示请求体太大，直接算溢出
    if (e.statusCode === 413) return true;
    if (OVERFLOW_PATTERN.test(`${e.message} ${e.responseBody ?? ""}`))
      return true;
  }
  return false;
}

/**
 * Where to split `messages` so that roughly the last `keepRecentTokens` stay
 * verbatim; everything before the index gets summarized. 0 means there's
 * nothing to summarize.
 *
 * The kept part may start at a user or an assistant message, so a long
 * single-request run can be cut mid-turn. It never starts at a tool message,
 * which would separate results from their calls.
 */
export function findCutIndex(
  messages: ModelMessage[],
  keepRecentTokens: number
): number {
  if (keepRecentTokens <= 0) return messages.length;
  const isCut = (i: number) => {
    const role = messages[i]!.role;
    // 只有 user 和 assistant 可以当起点。tool 不行
    // 因为工具结果必须和产生它的那条 assistant 调用留在同一侧，否则请求发给模型时，结果对不上调用
    return role === "user" || role === "assistant";
  };
  let kept = 0;
  /**  接下来要找一个合法的起点，而且优先让保留区变小，而不是变大：
   * 先从 i 向后找:
   * i 本身是 user 或 assistant，就返回 i，保留区就是刚刚量过的这段
   * i 是 tool，就继续往后，找到下一条 user 或 assistant。保留区比刚才量的更小
   * 向后找不到，再从 i - 1 向前找:
   * 会把已经超量的那条也留在原文里。这是为了不把 tool 结果和它的调用拆开，所以允许比预算多留一点
   * 下标 1 到末尾全是 tool、没有任何合法起点，返回 0。宁可不压，也不让保留区以 tool 消息开头
   */
  for (let i = messages.length - 1; i > 0; i--) {
    kept += estimateMessageTokens(messages[i]!);
    // 凑满之前循环就结束，说明整段对话的尾巴还放得进预算，最后一行返回 0，这次不压缩
    if (kept < keepRecentTokens) continue;
    // Prefer keeping a bit less over keeping more than asked.
    for (let j = i; j < messages.length; j++) if (isCut(j)) return j;
    for (let j = i - 1; j > 0; j--) if (isCut(j)) return j;
    return 0;
  }
  return 0;
}

/** Per tool result; the summary needs the gist, and the full text can be re-fetched. */
const RESULT_CHARS = 2_000;

/** Flattens messages into a transcript, since the summarizer must not try to continue the conversation. 
 图片和文件只会被序列化成 [image]、[file] 这样的占位符，而不是完整多模态内容
[User]: 帮我修改登录模块
[Assistant]: 我先阅读相关代码
[Tool call]: read_file {"path":"src/login.ts"}
[Tool result: read_file]: ...
[Assistant]: 发现登录校验问题
[Tool call]: edit_file {...}
*/
export function serializeForSummary(messages: ModelMessage[]): string {
  const lines: string[] = [];
  for (const m of messages) {
    if (typeof m.content === "string") {
      lines.push(`[${label(m.role)}]: ${m.content}`);
      continue;
    }
    for (const p of m.content) {
      switch (p.type) {
        case "text":
          lines.push(`[${label(m.role)}]: ${p.text}`);
          break;
        case "tool-call":
          lines.push(
            `[Tool call] ${p.toolName} ${truncateMiddle(
              JSON.stringify(p.input),
              RESULT_CHARS
            )}`
          );
          break;
        case "tool-result": {
          const kind = p.output.type.startsWith("error")
            ? "Tool error"
            : "Tool result";
          lines.push(
            `[${kind}: ${p.toolName}]: ${truncateMiddle(
              toolOutputText(p.output),
              RESULT_CHARS
            )}`
          );
          break;
        }
        case "image":
        case "file":
          lines.push(`[${label(m.role)}]: [${p.type}]`);
          break;
      }
    }
  }
  return lines.join("\n\n");
}

const label = (role: ModelMessage["role"]) =>
  role === "assistant" ? "Assistant" : role === "user" ? "User" : role;

const SUMMARY_SYSTEM = `You compact a coding agent's conversation. Your summary replaces the messages it covers, so the agent must be able to continue the work from the summary alone. You only write the summary; do not continue the conversation or call tools.

First think inside <analysis> tags: go through the transcript in order and note each user request, what the agent did, decisions, errors and fixes, and where things stand.

Then write the summary inside <summary> tags with these sections:

1. Primary request and intent: every explicit user request, in detail.
2. User messages: all user messages (not tool results), verbatim when short. Corrections and preferences matter most.
3. Key decisions and technical context: conventions, constraints, approaches chosen and rejected.
4. Files and code: files read, created or modified, why each matters, and code snippets for changes that matter.
5. Errors and fixes: what went wrong and how it was resolved, including what the user said about it.
6. Progress: done / in progress / blocked.
7. Current work: exactly what was being worked on right before this summary, with file names and code.
8. Next step: the next step, only if it follows directly from the latest request; quote that request verbatim. Otherwise "none".

Copy identifiers exactly: file paths, function names, commands, URLs, error messages, version numbers. Leave out pleasantries and anything that no longer matters. Write in the language the user writes in.`;

export interface SummaryRequest {
  system: string;
  prompt: string;
}

export type Summarizer = (
  request: SummaryRequest
) => Promise<{ text: string; usage?: LanguageModelUsage }>;

export function buildSummaryRequest(
  messages: ModelMessage[],
  /** `maxTokens` caps the transcript so the summary request itself fits the window. */
  opts: { previousSummary?: string; instructions?: string; maxTokens: number }
): SummaryRequest {
  const parts: string[] = [];
  if (opts.previousSummary)
    parts.push(
      `The transcript continues from an earlier summary. Merge the two: keep whatever from the earlier summary still matters and update progress and current work.\n\n<earlier-summary>\n${opts.previousSummary}\n</earlier-summary>`
    );
  let transcript = serializeForSummary(messages);
  const tokens = estimateTextTokens(transcript);
  // opts.maxTokens 是摘要请求自己允许占用的 token 上限，调用方传的是上下文窗口的 60%
  // Cut the middle: the start (the original request) and the end (current work) matter most.
  if (tokens > opts.maxTokens)
    transcript = truncateMiddle(
      transcript,
      Math.floor((transcript.length * opts.maxTokens) / tokens)
    );
  parts.push(`<transcript>\n${transcript}\n</transcript>`);
  if (opts.instructions)
    parts.push(`Additional instructions: ${opts.instructions}`);
  return { system: SUMMARY_SYSTEM, prompt: parts.join("\n\n") };
}

/** The <summary> block, or the whole reply minus the scratchpad if the model skipped the tags. 
 * 模型按要求写时，回复里先有 <analysis>，再有 <summary>。正则从 <summary> 开始抓，[\s\S]*? 跨行、非贪婪，
 * 遇到 </summary> 就停。模型忘了写结束标签时，$ 让它一直抓到文末。抓到的是第 1 个捕获组，也就是标签里面的正文；外面的分析不会进去

一个 <summary> 都没有时，退而把成对的 <analysis>...</analysis> 删掉，剩下的当作摘要
*/
export function extractSummary(reply: string): string {
  const tagged = reply.match(/<summary>([\s\S]*?)(?:<\/summary>|$)/);
  const text = tagged
    ? tagged[1]!
    : reply.replace(/<analysis>[\s\S]*?<\/analysis>/g, "");
  return text.trim();
}

/**
 * Facts read off the tool calls rather than left to the summarizer: which
 * files were touched and the latest plan. Merged with the previous
 * compaction's, since those messages are gone.
 */
export function collectDetails(
  messages: ModelMessage[],
  previous?: CompactionDetails
): CompactionDetails {
  const read = new Set(previous?.readFiles);
  const modified = new Set(previous?.modifiedFiles);
  let plan = previous?.plan;
  for (const m of messages) {
    if (m.role !== "assistant" || typeof m.content === "string") continue;
    for (const p of m.content) {
      if (p.type !== "tool-call") continue;
      const input = (p.input ?? {}) as Record<string, any>;
      if (p.toolName === "read_file" && typeof input.path === "string")
        read.add(input.path);
      if (
        (p.toolName === "edit_file" || p.toolName === "write_file") &&
        typeof input.path === "string"
      )
        modified.add(input.path);
      if (p.toolName === "update_plan" && Array.isArray(input.plan))
        plan = renderPlan(input.plan);
    }
  }
  for (const f of modified) read.delete(f);
  return { readFiles: [...read], modifiedFiles: [...modified], plan };
}

const MARKS: Record<string, string> = {
  pending: "[ ]",
  in_progress: "[>]",
  completed: "[x]",
};

function renderPlan(plan: { step?: string; status?: string }[]): string {
  return plan
    .map((s) => `${MARKS[s.status ?? ""] ?? "[ ]"} ${s.step ?? ""}`)
    .join("\n");
}

/** What goes into the summary message: the prose plus the extracted facts.
 * 这条字符串随后被包成一条 user 消息，放在 summary 之后， 保留下来的原文之前
    这里是 LLM 生成的总结...

    <plan>
    [x] 阅读代码
    [x] 修改 auth.ts
    [ ] 执行集成测试
    </plan>

    <read-files>
    src/user.ts
    </read-files>

    <modified-files>
    src/auth.ts
    </modified-files>
 * 
 */
export function renderSummary(
  summary: string,
  details: CompactionDetails
): string {
  const parts = [summary];
  if (details.plan) parts.push(`<plan>\n${details.plan}\n</plan>`);
  if (details.readFiles.length > 0)
    parts.push(`<read-files>\n${details.readFiles.join("\n")}\n</read-files>`);
  if (details.modifiedFiles.length > 0)
    parts.push(
      `<modified-files>\n${details.modifiedFiles.join("\n")}\n</modified-files>`
    );
  return parts.join("\n\n");
}

/** Undoes `renderSummary`'s additions; the details are carried separately and re-rendered.
 * 这是 renderSummary 的逆操作
 */
export function summaryProse(rendered: string): string {
  return rendered
    .replace(/\n*<(plan|read-files|modified-files)>[\s\S]*?<\/\1>/g, "")
    .trim();
}

/** Used when the summarizer fails but the context must shrink anyway: keep what can be kept without a model. */
export function fallbackSummary(
  messages: ModelMessage[],
  previousSummary?: string
): string {
  const requests = messages
    .filter((m) => m.role === "user" && typeof m.content === "string")
    .map(
      (m) =>
        `- ${truncateMiddle(
          (m.content as string)
            .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
            .trim(),
          500
        )}`
    )
    .filter((line) => line !== "- ");
  return [
    "Automatic summarization failed, so earlier messages were dropped without a full summary.",
    previousSummary && `Earlier summary:\n${previousSummary}`,
    requests.length > 0 &&
      `User messages from the dropped part:\n${requests.join("\n")}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}
