import type { ModelMessage } from "ai";
import { randomUUID } from "node:crypto";
import type { Conversation } from "../session/conversation";
import { limitStepOutputs } from "../tools/truncate";
import {
  buildSummaryRequest,
  collectDetails,
  extractSummary,
  fallbackSummary,
  findCutIndex,
  renderSummary,
  summaryProse,
  type Summarizer,
} from "./compaction";
import { microcompact } from "./prune";

export interface ContextOptions {
  contextWindow: number;
  /** Auto-compaction starts once the next prompt is estimated above this share of the window. */
  compactAt: number;
  /** Microcompact alone is enough if it gets the prompt below this share. */
  microcompactTarget: number;
  /** Past this share, giving up isn't an option: if summarizing fails, old messages are dropped.
   * 过了这条线，摘要失败也必须把旧消息丢掉
   */
  hardLimit: number;
  /** Recent conversation kept verbatim by auto-compaction.
   * 自动摘要时，尾部大约这么多 token 保持原文
   */
  keepRecentTokens: number;
  keepRecentToolResults: number; // microcompact 时，最新 n 条工具结果不动
  /** All tool results of one step together.
   * 一步里所有文本工具结果的合计上限
   */
  stepResultBudgetChars: number;
  /** Auto-compaction pauses after this many failed summaries in a row.
   * 自动摘要连败这么多次后暂停，除非已经顶到 hard limit
   */
  maxConsecutiveFailures: number;
}

export function contextOptions(contextWindow: number): ContextOptions {
  return {
    contextWindow,
    compactAt: 0.8,
    microcompactTarget: 0.6,
    hardLimit: 0.95,
    keepRecentTokens: Math.min(20_000, Math.floor(contextWindow * 0.15)),
    keepRecentToolResults: 5,
    // a quarter of the window at a conservative ~3 chars per token
    stepResultBudgetChars: Math.floor(contextWindow * 0.25 * 3),
    maxConsecutiveFailures: 3,
  };
}

export type CompactReason = "manual" | "auto" | "overflow";

export interface CompactReport {
  tokensBefore: number;
  tokensAfter: number;
  summarizedMessages: number;
  keptMessages: number;
  /** The summarizer failed and a minimal summary was used. */
  fallback: boolean;
}

const fmt = (tokens: number) => `${(tokens / 1000).toFixed(1)}k`;

/**
 * Keeps the conversation inside the context window, cheapest measure first:
 *
 * 1. Token estimate (Layer 1) decides whether anything needs to happen.
 * 2. Step budget (Layer 2) shrinks a step's tool results before they're sent.
 * 3. Microcompact clears old tool results when the context gets full.
 * 4. Summary compaction replaces older messages with an LLM summary.
 *
 * Every edit to sent messages invalidates the provider's prompt cache from
 * that point on, so 3–4 only run when the context is nearly full and would
 * have to change anyway.
 */
export class ContextManager {
  /** Tokens sent besides messages (system prompt, tool schemas); set before each step. */
  baseTokens = 0;
  /** Called with files whose content the model no longer has (paths as written in tool calls). */
  onFilesDropped: (paths: string[]) => void = () => {};
  private failures = 0;

  constructor(
    readonly conversation: Conversation,
    private summarize: Summarizer,
    readonly options: ContextOptions,
    private log: (message: string) => void = (m) =>
      console.log(`\n[context] ${m}`)
  ) {}

  /** Estimated prompt size of the next request.
   * estimate() 问的是下一次请求大概多大，算法在 Conversation 里
   */
  estimate(): number {
    return this.conversation.estimateTokens(this.baseTokens);
  }

  tokensAt(ratio: number): number {
    return Math.floor(this.options.contextWindow * ratio);
  }

  async beforeStep(): Promise<void> {
    if (this.estimate() < this.tokensAt(this.options.compactAt)) return;

    const before = this.estimate();
    const { cleared, files } = this.conversation.edit((entries) =>
      microcompact(entries, this.options.keepRecentToolResults)
    );
    this.onFilesDropped(files);
    if (cleared > 0)
      this.log(
        `microcompact cleared ${cleared} old tool results: ~${fmt(
          before
        )} → ~${fmt(this.estimate())} tokens`
      );
    if (this.estimate() < this.tokensAt(this.options.microcompactTarget))
      return;

    const paused = this.failures >= this.options.maxConsecutiveFailures;
    if (paused && this.estimate() < this.tokensAt(this.options.hardLimit))
      return;
    await this.compact("auto");
  }

  /** Call on a step's response messages before appending them. */
  async limitStepResults(messages: ModelMessage[]) {
    const shrunk = await limitStepOutputs(
      messages,
      this.options.stepResultBudgetChars
    );
    if (shrunk > 0)
      this.log(
        `this step's tool results were over budget; shrank the ${shrunk} largest`
      );
  }

  /**
   * Summarizes older messages and keeps the recent ones. Manual compaction
   * summarizes everything. Returns undefined when there was nothing to do or
   * the summarizer failed and the context could wait.
   * Reason	    触发来源	              原样保留的历史  
    manual	    用户执行 /compact	     不保留旧消息，全部纳入摘要
    auto	      达到自动压缩条件	      保留默认近期 Token 数量
    overflow	  模型 API 报上下文溢出	  只保留默认近期 Token 数量的一半
   */
  async compact(
    reason: CompactReason,
    instructions?: string
  ): Promise<CompactReport | undefined> {
    const conversation = this.conversation;
    const messages = conversation.entries.map((e) => e.message);
    const keep =
      reason === "manual"
        ? 0
        : reason === "overflow"
        ? this.options.keepRecentTokens / 2
        : this.options.keepRecentTokens;
    const cut = findCutIndex(messages, keep);
    if (cut === 0) return undefined;

    const covered = messages.slice(0, cut);
    const previous = conversation.compaction;
    const previousSummary = previous && summaryProse(previous.summary);
    const tokensBefore = this.estimate();
    this.log(
      `summarizing ${cut} messages (~${fmt(tokensBefore)} tokens in context)…`
    );

    let summary: string;
    let fallback = false;
    try {
      const { text } = await this.summarize(
        buildSummaryRequest(covered, {
          previousSummary,
          instructions,
          maxTokens: this.tokensAt(0.6),
        })
      );
      summary = extractSummary(text);
      if (!summary) throw new Error("the summarizer returned nothing");
      this.failures = 0;
    } catch (err) {
      this.failures++;
      const why = err instanceof Error ? err.message : String(err);
      const mustShrink =
        reason === "overflow" ||
        tokensBefore >= this.tokensAt(this.options.hardLimit);
      if (!mustShrink) {
        if (reason === "manual") throw err;
        const paused = this.failures >= this.options.maxConsecutiveFailures;
        this.log(
          `summarizing failed (${why})${
            paused
              ? `; auto-compaction paused after ${this.failures} failures in a row`
              : ""
          }`
        );
        return undefined;
      }
      this.log(
        `summarizing failed (${why}); dropping older messages with a minimal summary`
      );
      summary = fallbackSummary(covered, previousSummary);
      fallback = true;
    }

    const details = collectDetails(covered, previous?.details);
    // Files the summarized part read or wrote, unless the kept part has them too.
    const dropped = collectDetails(covered);
    const kept = collectDetails(messages.slice(cut));
    const stillInContext = new Set([...kept.readFiles, ...kept.modifiedFiles]);
    this.onFilesDropped(
      [...dropped.readFiles, ...dropped.modifiedFiles].filter(
        (p) => !stillInContext.has(p)
      )
    );
    conversation.applyCompaction(
      {
        type: "compaction",
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        summary: renderSummary(summary, details),
        firstKeptId: conversation.entries[cut]?.id,
        tokensBefore,
        details,
      },
      cut
    );
    const report: CompactReport = {
      tokensBefore,
      tokensAfter: this.estimate(),
      summarizedMessages: cut,
      keptMessages: conversation.entries.length,
      fallback,
    };
    this.log(
      `compacted ${cut} messages into a summary, kept ${
        report.keptMessages
      }: ~${fmt(tokensBefore)} → ~${fmt(report.tokensAfter)} tokens`
    );
    return report;
  }
}
