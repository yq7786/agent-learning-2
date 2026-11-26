import { generateText, type ToolSet } from "ai";
import type { Summarizer } from "../context/compaction";
import { ContextManager, contextOptions } from "../context/manager";
import { estimateTextTokens, estimateToolTokens } from "../context/tokens";
import type { PromptContext, PromptPipe } from "../prompt/pipe";
import { createPromptPipe } from "../prompt/sections";
import type { Conversation } from "../session/conversation";
import type { ToolRegistry } from "../tools";
import { CONTEXT_WINDOW, model } from "./model";
import { withRetry } from "./retry";
import type { UsageTracker } from "./usage";

const SUMMARY_MAX_OUTPUT_TOKENS = 8_000;

/**
 * Everything one chat session runs on. Tools, usage and the system prompt
 * live for the process; the conversation (and its context manager) can be
 * swapped by /resume.
 */
export class AgentSession {
  conversation!: Conversation;
  context!: ContextManager;
  readonly prompt: PromptPipe = createPromptPipe();

  constructor(
    readonly registry: ToolRegistry,
    readonly usage: UsageTracker,
    conversation: Conversation
  ) {
    this.open(conversation);
  }

  /**
   * Swaps in another conversation. Tool state (files read, shell cwd,
   * background jobs) belongs to the old one, so it is reset. Returns the
   * background jobs that were stopped.
   */
  async switchTo(conversation: Conversation): Promise<string[]> {
    this.conversation.flush();
    const stopped = await this.registry.resetSession();
    this.open(conversation);
    return stopped;
  }

  private open(conversation: Conversation) {
    this.conversation = conversation;
    this.context = new ContextManager(
      conversation,
      createSummarizer(this.usage),
      contextOptions(CONTEXT_WINDOW)
    );
    this.context.baseTokens = this.baseTokens();
    this.context.onFilesDropped = (paths) => this.registry.forgetFiles(paths);
  }

  promptContext(): PromptContext {
    return { cwd: this.registry.cwd, now: new Date(), registry: this.registry };
  }

  /** Sent with every request besides the messages: system prompt and tool schemas. */
  baseTokens(tools: ToolSet = this.registry.toolSet()): number {
    return (
      estimateTextTokens(this.prompt.system(this.promptContext())) +
      estimateToolTokens(tools)
    );
  }
}

/** Summaries come from the same model, without tools; their tokens count toward usage. */
function createSummarizer(usage: UsageTracker): Summarizer {
  return async ({ system, prompt }) => {
    const result = await withRetry(() =>
      generateText({
        model,
        system,
        prompt,
        maxRetries: 0,
        maxOutputTokens: SUMMARY_MAX_OUTPUT_TOKENS,
      })
    );
    usage.record(result.usage);
    return { text: result.text, usage: result.usage };
  };
}
