import type { ModelMessage } from "ai";
import { randomUUID } from "node:crypto";
import {
  estimateMessagesTokens,
  estimateMessageTokens,
} from "../context/tokens";
import { replay, type CompactionEntry, type SessionStore } from "./store";

/** A message plus the identity and age the context layers need; array indexes shift on compaction, ids don't. */
export interface Entry {
  id: string;
  /** When the message was added (ms). */
  at: number;
  message: ModelMessage;
}

const INTERRUPTED =
  "[No result: the session ended before this tool call finished. Check its effects before retrying.]";

/**
 * The live conversation: what the model sees (`messages()`), backed by the
 * session file. In-place edits like clearing old tool results stay in memory;
 * the file keeps the original messages.
 */
export class Conversation {
  entries: Entry[] = []; // 保存当前活跃的对话消息
  /** Covers everything before `entries`.
   * 保存此前被压缩部分的摘要*/
  compaction?: CompactionEntry;
  /** entries[0, persisted) are already on disk.
   * 记录已经写入磁盘的消息数量 */
  private persisted = 0;
  /** Exact prompt size from the last API response, and how many entries it covered. */
  private anchor?: { tokens: number; entries: number };

  constructor(readonly store?: SessionStore) {}

  static resume(store: SessionStore): Conversation {
    const conversation = new Conversation(store);
    const { messages, compaction } = replay(store.entries());
    conversation.compaction = compaction;
    conversation.entries = messages.map((e) => ({
      id: e.id,
      at: Date.parse(e.timestamp),
      message: e.message,
    }));
    conversation.persisted = conversation.entries.length;
    /**
     * 模型 API 要求：助手消息里的每个 tool-call，后面都要有对应 toolCallId 的 tool 结果
     * 缺了结果，下一次请求会被拒绝
     * 进程若死在模型调用或工具执行过程中，这一步还没写入，对应的 tool 结果还没写完
     * 这里 closeDanglingToolCalls() 会在检测到尾部 Assistant 消息包含未完成的 Tool Call 时，补入错误结果
     */
    conversation.closeDanglingToolCalls();
    conversation.flush();
    return conversation;
  }

  get id(): string | undefined {
    return this.store?.id;
  }

  /** The prompt for the next model call. */
  messages(): ModelMessage[] {
    const messages = this.entries.map((e) => e.message);
    return this.compaction
      ? [summaryMessage(this.compaction.summary), ...messages]
      : messages;
  }

  append(...messages: ModelMessage[]) {
    const at = Date.now();
    for (const message of messages)
      this.entries.push({ id: randomUUID(), at, message });
  }

  /**
   * Adds <system-reminder>s to the trailing user message if it hasn't been
   * sent yet, otherwise as a new user message. Either way nothing the provider
   * has cached changes.
   */
  remind(texts: string[]) {
    if (texts.length === 0) return;
    const reminder = texts
      .map((t) => `<system-reminder>${t}</system-reminder>`)
      .join("\n");
    const last = this.entries.at(-1);
    if (
      last &&
      this.entries.length > this.persisted &&
      last.message.role === "user" &&
      typeof last.message.content === "string"
    )
      last.message.content += `\n\n${reminder}`;
    else this.append({ role: "user", content: reminder });
  }

  /** Writes new entries. Call it right before a model call, once the trailing message is final.
   * 只写入新增消息  */
  flush() {
    // 所以除了测试，几乎没有真实的 use case会导致 !this.store 为 true
    // if (!this.store) {
    //   this.persisted = this.entries.length;
    //   return;
    // }

    // 假设当前 Conversation.entries 有 10 条消息，但是 persisted = 7
    // 那么 slice(this.persisted) 只会取出最后新增的 3 条
    for (const e of this.entries.slice(this.persisted))
      this.store!.append({
        type: "message",
        id: e.id,
        timestamp: new Date(e.at).toISOString(),
        message: e.message,
      });
    this.persisted = this.entries.length;
  }

  /**
   * Records the size the API reported. Input plus output covers everything up
   * to the latest assistant message; tool results after it are still unsent.
   */
  recordUsage(promptAndOutputTokens: number | undefined) {
    if (promptAndOutputTokens === undefined) return;
    const lastAssistant = this.entries.findLastIndex(
      (e) => e.message.role === "assistant"
    );
    this.anchor = { tokens: promptAndOutputTokens, entries: lastAssistant + 1 };
  }

  /**
   * Prompt size of the next request: the last reported size plus estimates for
   * what was added since. With no report yet (new session, just compacted),
   * everything is estimated on top of `baseTokens` (system prompt + tools).
   */
  estimateTokens(baseTokens: number): number {
    if (this.anchor)
      return (
        this.anchor.tokens +
        estimateMessagesTokens(
          this.entries.slice(this.anchor.entries).map((e) => e.message)
        )
      );
    const summary = this.compaction
      ? estimateMessageTokens(summaryMessage(this.compaction.summary))
      : 0;
    return (
      baseTokens +
      summary +
      estimateMessagesTokens(this.entries.map((e) => e.message))
    );
  }

  /** Runs an in-place edit of old messages and takes what it saved off the anchor. */
  edit<T>(fn: (entries: Entry[]) => T): T {
    const covered = () =>
      this.anchor
        ? estimateMessagesTokens(
            this.entries.slice(0, this.anchor.entries).map((e) => e.message)
          )
        : 0;
    const before = covered();
    const result = fn(this.entries);
    if (this.anchor)
      this.anchor.tokens = Math.max(
        0,
        this.anchor.tokens - (before - covered())
      );
    return result;
  }

  /** Replaces entries[0, keptFrom) with the compaction's summary. */
  applyCompaction(compaction: CompactionEntry, keptFrom: number) {
    this.flush();
    this.store?.append(compaction);
    this.compaction = compaction;
    this.entries = this.entries.slice(keptFrom);
    this.persisted = this.entries.length;
    this.anchor = undefined;
  }

  /**
   * Every tool call needs a result or the API rejects the request. Steps are
   * saved whole, so this only matters if the file was cut off mid-step.
   */
  private closeDanglingToolCalls() {
    const last = this.entries.at(-1)?.message;
    // 工具调用只会以结构化的 tool-call 片段出现在数组里，纯字符串里没有需要配对的调用
    if (last?.role !== "assistant" || typeof last.content === "string") return;
    // 一条助手消息里可以同时有文字和多次工具调用，calls 里就是这些调用
    const calls = last.content.filter((p) => p.type === "tool-call");
    if (calls.length === 0) return; // 说明这是一条只含文本片段的助手消息
    this.append({
      role: "tool",
      content: calls.map((c) => ({
        type: "tool-result" as const,
        toolCallId: c.toolCallId,
        toolName: c.toolName,
        output: { type: "error-text" as const, value: INTERRUPTED },
      })),
    });
  }
}

export function summaryMessage(summary: string): ModelMessage {
  return {
    role: "user",
    content: `This session continues an earlier conversation that was compacted to save context. Summary of the earlier part:\n\n<summary>\n${summary}\n</summary>\n\nThe messages after this one are verbatim.`,
  };
}
