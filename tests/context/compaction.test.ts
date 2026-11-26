import { describe, expect, test } from "bun:test";
import type { ModelMessage } from "ai";
import {
  buildSummaryRequest,
  collectDetails,
  extractSummary,
  findCutIndex,
  renderSummary,
  serializeForSummary,
  summaryProse,
} from "../../src/context/compaction";
import { call, result, say, user } from "./helpers";

/** One request that ran many tool steps: user, then (call, result) pairs. */
function longTurn(steps: number, chars: number): ModelMessage[] {
  const messages: ModelMessage[] = [user("fix the build")];
  for (let i = 0; i < steps; i++)
    messages.push(call(`c${i}`, "bash", { command: `step ${i}` }), result(`c${i}`, "bash", "x".repeat(chars)));
  return messages;
}

describe("findCutIndex", () => {
  test("can cut in the middle of a single long turn, at an assistant message", () => {
    const messages = longTurn(20, 4_000);
    const cut = findCutIndex(messages, 3_000);
    expect(cut).toBeGreaterThan(0);
    expect(messages[cut]!.role).toBe("assistant");
  });

  test("never starts the kept part at a tool result", () => {
    const messages = longTurn(10, 4_000);
    for (const keep of [500, 1_000, 1_500, 2_000, 5_000])
      expect(messages[findCutIndex(messages, keep)]?.role).not.toBe("tool");
  });

  test("0 when everything fits in the kept part; everything when keeping nothing", () => {
    const messages = [user("hi"), say("hello")];
    expect(findCutIndex(messages, 10_000)).toBe(0);
    expect(findCutIndex(messages, 0)).toBe(2);
  });
});

describe("summary request", () => {
  test("the transcript includes tool-call arguments, not just text", () => {
    const text = serializeForSummary([call("1", "edit_file", { path: "src/a.ts" }), result("1", "edit_file", "ok")]);
    expect(text).toContain('[Tool call] edit_file {"path":"src/a.ts"}');
    expect(text).toContain("[Tool result: edit_file]: ok");
  });

  test("cuts the middle of an oversized transcript to fit the token cap", () => {
    const messages = [user("FIRST REQUEST"), ...longTurn(50, 2_000).slice(1), user("LAST REQUEST")];
    const { prompt } = buildSummaryRequest(messages, { maxTokens: 2_000 });
    expect(prompt.length).toBeLessThan(9_000);
    expect(prompt).toContain("FIRST REQUEST");
    expect(prompt).toContain("LAST REQUEST");
  });

  test("asks to merge an earlier summary", () => {
    const { prompt } = buildSummaryRequest([user("x")], { previousSummary: "OLD", maxTokens: 1_000 });
    expect(prompt).toContain("<earlier-summary>\nOLD\n</earlier-summary>");
  });
});

describe("extractSummary", () => {
  test("takes the <summary> block and drops the analysis", () => {
    expect(extractSummary("<analysis>thinking</analysis>\n<summary>\nthe gist\n</summary>")).toBe("the gist");
  });

  test("falls back to the reply without the scratchpad", () => {
    expect(extractSummary("<analysis>x</analysis>plain")).toBe("plain");
  });
});

describe("collectDetails", () => {
  test("tracks read and modified files and the latest plan, merged with earlier ones", () => {
    const details = collectDetails(
      [
        call("1", "read_file", { path: "a.ts" }),
        call("2", "read_file", { path: "b.ts" }),
        call("3", "edit_file", { path: "b.ts" }),
        call("4", "update_plan", { plan: [{ step: "old", status: "pending" }] }),
        call("5", "update_plan", { plan: [{ step: "fix", status: "completed" }, { step: "test", status: "in_progress" }] }),
      ],
      { readFiles: ["z.ts"], modifiedFiles: [], plan: undefined }
    );
    expect(details).toEqual({
      readFiles: ["z.ts", "a.ts"],
      modifiedFiles: ["b.ts"],
      plan: "[x] fix\n[>] test",
    });
  });

  test("summaryProse strips what renderSummary added", () => {
    const details = { readFiles: ["a.ts"], modifiedFiles: ["b.ts"], plan: "[ ] x" };
    expect(summaryProse(renderSummary("the gist", details))).toBe("the gist");
  });
});
