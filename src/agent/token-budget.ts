import type { LanguageModelUsage } from "ai";

export type BudgetStatus = "ok" | "warn" | "exceeded";

export class TokenBudget {
  inputTokens = 0;
  outputTokens = 0;
  cachedInputTokens = 0;
  /** Input size of the most recent request, i.e. how full the context window was. */
  lastInputTokens = 0;
  private warned = false;

  constructor(
    readonly maxTotalTokens: number,
    private warnRatio = 0.8,
  ) {}

  get totalTokens() {
    return this.inputTokens + this.outputTokens;
  }

  record(usage: LanguageModelUsage) {
    const input = usage.inputTokens ?? 0;
    this.inputTokens += input;
    this.outputTokens += usage.outputTokens ?? 0;
    this.cachedInputTokens += usage.inputTokenDetails?.cacheReadTokens ?? 0;
    this.lastInputTokens = input;
  }

  status(): BudgetStatus {
    if (this.totalTokens >= this.maxTotalTokens) return "exceeded";
    if (this.totalTokens >= this.maxTotalTokens * this.warnRatio) return "warn";
    return "ok";
  }

  /** True the first time usage crosses the warn threshold. */
  shouldWarn(): boolean {
    if (this.warned || this.status() !== "warn") return false;
    this.warned = true;
    return true;
  }

  /**
   * The next request resends the whole history, so its input is at least the
   * previous step's input. Refuse to start a step that would already overflow.
   */
  canAffordNextStep(): boolean {
    return this.totalTokens + this.lastInputTokens < this.maxTotalTokens;
  }

  summary(): string {
    const pct = ((this.totalTokens / this.maxTotalTokens) * 100).toFixed(1);
    return `${this.totalTokens.toLocaleString()} / ${this.maxTotalTokens.toLocaleString()} tokens (${pct}%) — in ${this.inputTokens.toLocaleString()} (cached ${this.cachedInputTokens.toLocaleString()}), out ${this.outputTokens.toLocaleString()}`;
  }
}
