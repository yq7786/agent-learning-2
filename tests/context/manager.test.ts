import { describe, expect, test } from "bun:test";
import type { Summarizer } from "../../src/context/compaction";
import { ContextManager, contextOptions } from "../../src/context/manager";
import { CLEARED_PREFIX } from "../../src/context/prune";
import { Conversation } from "../../src/session/conversation";
import { call, outputOf, result, say, user } from "./helpers";

const WINDOW = 20_000;

function setup(summarize: Summarizer) {
  const conversation = new Conversation();
  const calls: string[] = [];
  const manager = new ContextManager(
    conversation,
    async (req) => {
      calls.push(req.prompt);
      return summarize(req);
    },
    { ...contextOptions(WINDOW), keepRecentTokens: 1_000, keepRecentToolResults: 2 },
    () => {}
  );
  return { conversation, manager, calls };
}

const ok: Summarizer = async () => ({ text: "<summary>did things</summary>" });
const failing: Summarizer = async () => {
  throw new Error("summarizer down");
};

/** n read_file steps of `chars` each, then a final answer. */
function addReads(conversation: Conversation, n: number, chars: number) {
  conversation.append(user("read everything"));
  for (let i = 0; i < n; i++)
    conversation.append(
      call(`c${i}`, "read_file", { path: `f${i}.ts` }),
      result(`c${i}`, "read_file", "x".repeat(chars))
    );
  conversation.append(say("done"));
}

describe("ContextManager.beforeStep", () => {
  test("does nothing below the threshold", async () => {
    const { conversation, manager, calls } = setup(ok);
    addReads(conversation, 3, 1_000);
    await manager.beforeStep();
    expect(calls).toHaveLength(0);
    expect(outputOf(conversation.entries[2]!.message)).toBe("x".repeat(1_000));
  });

  test("microcompact first; no LLM call if that is enough", async () => {
    const { conversation, manager, calls } = setup(ok);
    addReads(conversation, 10, 8_000); // ~20k tokens, almost all in old results
    await manager.beforeStep();
    expect(calls).toHaveLength(0);
    expect(outputOf(conversation.entries[2]!.message)).toStartWith(CLEARED_PREFIX);
    expect(manager.estimate()).toBeLessThan(WINDOW * 0.6);
  });

  test("summarizes when microcompact can't free enough, keeping recent messages and file facts", async () => {
    const { conversation, manager, calls } = setup(ok);
    conversation.append(user("edit stuff"));
    for (let i = 0; i < 24; i++)
      conversation.append(
        call(`e${i}`, "edit_file", { path: `f${i}.ts`, new_string: "y".repeat(3_000) }),
        result(`e${i}`, "edit_file", "edited")
      );
    const before = conversation.entries.length;
    await manager.beforeStep();
    expect(calls).toHaveLength(1);
    expect(conversation.compaction?.summary).toContain("did things");
    expect(conversation.compaction?.summary).toContain("<modified-files>\nf0.ts");
    expect(conversation.entries.length).toBeLessThan(before);
    expect(conversation.entries[0]!.message.role).toBe("assistant");
    expect(manager.estimate()).toBeLessThan(WINDOW * 0.6);
  });

  test("pauses auto-compaction after repeated failures", async () => {
    const { conversation, manager, calls } = setup(failing);
    conversation.append(user("go"));
    for (let i = 0; i < 24; i++)
      conversation.append(call(`e${i}`, "edit_file", { path: "a", new_string: "y".repeat(3_000) }), result(`e${i}`, "edit_file", "ok"));
    for (let i = 0; i < 5; i++) await manager.beforeStep();
    expect(calls).toHaveLength(3);
    expect(conversation.compaction).toBeUndefined();
  });
});

describe("ContextManager.compact", () => {
  test("manual compaction summarizes everything and surfaces summarizer errors", async () => {
    const { conversation, manager } = setup(ok);
    conversation.append(user("hi"), say("hello"));
    const report = await manager.compact("manual", "focus on X");
    expect(report?.summarizedMessages).toBe(2);
    expect(conversation.entries).toHaveLength(0);
    expect(conversation.messages()[0]!.content).toContain("did things");

    const failed = setup(failing);
    failed.conversation.append(user("hi"));
    await expect(failed.manager.compact("manual")).rejects.toThrow("summarizer down");
  });

  test("on overflow a failed summary still shrinks the context, keeping user messages", async () => {
    const { conversation, manager } = setup(failing);
    addReads(conversation, 10, 4_000);
    const report = await manager.compact("overflow");
    expect(report?.fallback).toBe(true);
    expect(conversation.compaction?.summary).toContain("- read everything");
  });

  test("reports files whose content was summarized away, but not ones the kept part still has", async () => {
    const { conversation, manager } = setup(ok);
    const dropped: string[] = [];
    manager.onFilesDropped = (paths) => dropped.push(...paths);
    conversation.append(
      user("go"),
      call("1", "read_file", { path: "old.ts" }),
      result("1", "read_file", "x".repeat(8_000)),
      call("2", "read_file", { path: "both.ts" }),
      result("2", "read_file", "x".repeat(8_000)),
      call("3", "read_file", { path: "both.ts" }),
      result("3", "read_file", "short"),
      say("done")
    );
    await manager.compact("auto");
    expect(dropped).toEqual(["old.ts"]);
  });

  test("a second compaction merges the earlier summary", async () => {
    const { conversation, manager, calls } = setup(ok);
    conversation.append(user("one"), say("a"));
    await manager.compact("manual");
    conversation.append(user("two"), say("b"));
    await manager.compact("manual");
    expect(calls[1]).toContain("<earlier-summary>\ndid things\n</earlier-summary>");
  });
});
