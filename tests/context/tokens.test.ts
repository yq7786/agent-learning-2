import { describe, expect, test } from "bun:test";
import { estimateMessageTokens, estimateTextTokens } from "../../src/context/tokens";
import { call, result, user } from "./helpers";

describe("estimateTextTokens", () => {
  test("~4 ASCII chars per token", () => {
    expect(estimateTextTokens("a".repeat(400))).toBe(100);
  });

  test("CJK counts a token per character, not a quarter", () => {
    expect(estimateTextTokens("上下文工程")).toBe(5);
    expect(estimateTextTokens("abcd上下")).toBe(3);
  });
});

describe("estimateMessageTokens", () => {
  test("counts tool-call inputs and tool results, not just text", () => {
    const small = estimateMessageTokens(user("hi"));
    expect(estimateMessageTokens(call("1", "bash", { command: "x".repeat(400) }))).toBeGreaterThan(100);
    expect(estimateMessageTokens(result("1", "bash", "y".repeat(4000)))).toBeGreaterThan(1000);
    expect(small).toBeLessThan(10);
  });
});
