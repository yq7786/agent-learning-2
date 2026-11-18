import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { limitOutput, truncateMiddle } from "../../src/tools/truncate";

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
