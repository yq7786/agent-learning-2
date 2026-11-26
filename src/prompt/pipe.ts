import type { ToolRegistry } from "../tools";

export interface PromptContext {
  cwd: string;
  now: Date;
  registry: ToolRegistry;
}

export interface PromptSection {
  name: string;
  /**
   * "static": rendered once into the system prompt, which then stays
   * byte-for-byte the same for the whole session, so the provider can keep
   * serving it (and everything after it) from the prompt cache.
   *
   * "dynamic": rendered before every step. A changed value is delivered as a
   * <system-reminder> at the end of the conversation instead of editing the
   * system prompt.
   */
  kind: "static" | "dynamic";
  render(ctx: PromptContext): string | null;
}

export interface SectionReport {
  name: string;
  kind: PromptSection["kind"];
  /** Null when the section rendered nothing. */
  text: string | null;
}

/**
 * Assembles the system prompt from sections. Order sections from most to
 * least stable: a cache hit needs an identical prefix, so text that's the
 * same across sessions should come before text that isn't.
 */
export class PromptPipe {
  private sections: PromptSection[] = [];
  private frozen?: { system: string; report: SectionReport[] };
  // 避免重复提醒
  private lastSent = new Map<string, string>();

  use(...sections: PromptSection[]): this {
    if (this.frozen) throw new Error("The system prompt is already built");
    this.sections.push(...sections);
    return this;
  }

  /** Rendered on first call, then the same string every time. */
  system(ctx: PromptContext): string {
    if (!this.frozen) {
      const report = this.sections
        .filter((s) => s.kind === "static")
        .map((s) => ({ name: s.name, kind: s.kind, text: s.render(ctx) }));
      const system = report
        .flatMap((r) => (r.text ? [r.text] : []))
        .join("\n\n");
      // system 就是所有 static 系统提示词，report 比 system 多了 name 和 kind
      this.frozen = { system, report };
    }
    return this.frozen.system;
  }

  /** Dynamic sections whose text changed since they were last delivered. 
  星期一：
  render() → null
  不提醒

  星期二：
  render() → 日期已经变化
  发送提醒

  星期二后续 Step：
  内容没有变化
  不重复提醒

  星期三：
  提醒内容变化
  再次发送

  Dynamic Reminder 是如何送给模型的？

  在 loop.ts：
  const notices = registry.drainNotices();
  conversation.remind([
    ...prompt.reminders(     <- 这里, 然后进入 Conversation.remind()
      session.promptContext()
    ),
    ...notices,
  ]);
  */
  reminders(ctx: PromptContext): string[] {
    const out: string[] = [];
    for (const s of this.sections) {
      if (s.kind !== "dynamic") continue;
      const text = s.render(ctx);
      if (text === null) this.lastSent.delete(s.name);
      else if (this.lastSent.get(s.name) !== text) {
        this.lastSent.set(s.name, text);
        out.push(text);
      }
    }
    return out;
  }

  /** What each section contributes right now, for /context. */
  inspect(ctx: PromptContext): SectionReport[] {
    this.system(ctx);
    return [
      ...this.frozen!.report,
      ...this.sections
        .filter((s) => s.kind === "dynamic")
        .map((s) => ({ name: s.name, kind: s.kind, text: s.render(ctx) })),
    ];
  }
}
