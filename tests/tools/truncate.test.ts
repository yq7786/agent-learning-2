import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import type { ModelMessage } from "ai";
import { limitOutput, limitStepOutputs, truncateMiddle } from "../../src/tools/truncate";

const lines = (n: number) =>
  Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n");

describe("truncateMiddle", () => {
  test("leaves short text alone", () => {
    expect(truncateMiddle("hello", 10)).toBe("hello");
  });

  test("keeps head and tail on whole lines and reports what was cut", () => {
    const text = lines(1000);
    const out = truncateMiddle(text, 200);
    expect(out.startsWith("line 1\n")).toBe(true);
    expect(out.endsWith("line 1000")).toBe(true);
    expect(out).toMatch(/\.\.\. \[\d+ chars, \d+ lines omitted\] \.\.\./);
    for (const line of out.split("\n").filter((l) => !l.startsWith("...")))
      expect(line).toMatch(/^line \d+$/); // no half lines
    expect(out.length).toBeLessThan(300);
  });

  test("cuts mid-line when there are no newlines (e.g. minified JSON)", () => {
    const out = truncateMiddle("x".repeat(10_000), 100);
    expect(out).toContain("[9900 chars, 0 lines omitted]");
  });
});

describe("limitOutput", () => {
  test("spills the full text to a file and points the model at it", async () => {
    const text = lines(5000);
    const out = await limitOutput(text, {
      maxChars: 1000,
      toolName: "bash",
      toolCallId: "call/1",
    });
    const path = out.match(/Full output saved to (\S+?);/)?.[1];
    expect(path).toBeDefined();
    expect(path).toContain("bash-call_1.txt");
    expect(await readFile(path!, "utf8")).toBe(text);
  });

  test("returns text under the limit untouched", async () => {
    expect(
      await limitOutput("ok", { maxChars: 10, toolName: "t", toolCallId: "c" })
    ).toBe("ok");
  });
});

describe("limitStepOutputs", () => {
  const step = (...sizes: number[]): ModelMessage[] => [
    {
      role: "tool",
      content: sizes.map((n, i) => ({
        type: "tool-result" as const,
        toolCallId: `c${i}`,
        toolName: "bash",
        output: { type: "text" as const, value: lines(n) },
      })),
    },
  ];
  const sizes = (messages: ModelMessage[]) =>
    (messages[0]!.content as any[]).map((p) => p.output.value.length);

  test("leaves a step under budget alone", async () => {
    const messages = step(100, 100);
    expect(await limitStepOutputs(messages, 100_000)).toBe(0);
  });

  test("shrinks the largest results first until the step fits", async () => {
    const messages = step(3_000, 300, 2_000);
    const before = sizes(messages);
    expect(await limitStepOutputs(messages, 25_000, 2_000)).toBe(1);
    const after = sizes(messages);
    expect(after[0]).toBeLessThan(before[0]! / 2);
    expect(after[1]).toBe(before[1]);
    expect(after[2]).toBe(before[2]);
    expect((messages[0]!.content as any[])[0].output.value).toContain("Full output saved to");
  });
});
