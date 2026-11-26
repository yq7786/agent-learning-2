import type { LanguageModelUsage } from "ai";

/** Token usage of every request in this process, summaries included. */
export class UsageTracker {
  inputTokens = 0;
  outputTokens = 0;
  cachedInputTokens = 0;

  get totalTokens() {
    return this.inputTokens + this.outputTokens;
  }

  record(usage: LanguageModelUsage) {
    this.inputTokens += usage.inputTokens ?? 0;
    this.outputTokens += usage.outputTokens ?? 0;
    this.cachedInputTokens += usage.inputTokenDetails?.cacheReadTokens ?? 0;
  }

  summary(): string {
    return `${this.totalTokens.toLocaleString()} tokens — in ${this.inputTokens.toLocaleString()} (cached ${this.cachedInputTokens.toLocaleString()}), out ${this.outputTokens.toLocaleString()}`;
  }
}
