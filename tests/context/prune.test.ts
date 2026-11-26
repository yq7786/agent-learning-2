import { describe, expect, test } from "bun:test";
import { CLEARED_PREFIX, microcompact } from "../../src/context/prune";
import { call, entry, outputOf, readStep, result } from "./helpers";

describe("microcompact", () => {
  test("clears old results but keeps the most recent ones", () => {
    const entries = [1, 2, 3, 4].flatMap((n) => readStep(n, 2_000));
    expect(microcompact(entries, 2)).toEqual({ cleared: 2, files: ["src/file1.ts", "src/file2.ts"] });
    expect(outputOf(entries[1]!.message)).toStartWith(CLEARED_PREFIX);
    expect(outputOf(entries[3]!.message)).toStartWith(CLEARED_PREFIX);
    expect(outputOf(entries[5]!.message)).toBe("x".repeat(2_000));
    expect(outputOf(entries[7]!.message)).toBe("x".repeat(2_000));
  });

  test("the placeholder says how to get the content back", () => {
    const entries = [...readStep(1, 2_000), ...readStep(2, 10)];
    microcompact(entries, 1);
    expect(outputOf(entries[1]!.message)).toContain('Run read_file on "src/file1.ts" again');
  });

  test("points at the spill file when the output was saved to one", () => {
    const spilled = `${"x".repeat(1_000)}\n[Output was 99999 chars. Full output saved to /tmp/bash-c1.txt; use read_file]`;
    const entries = [entry(call("c1", "bash", { command: "make" })), entry(result("c1", "bash", spilled))];
    microcompact(entries, 0);
    expect(outputOf(entries[1]!.message)).toContain("still saved at /tmp/bash-c1.txt");
  });

  test("keeps errors, small results and tools whose output can't be re-fetched", () => {
    const entries = [
      entry(call("e", "bash", { command: "x" })),
      entry(result("e", "bash", "boom ".repeat(200), "error-text")),
      entry(call("s", "grep", { pattern: "x" })),
      entry(result("s", "grep", "tiny")),
      entry(call("p", "update_plan", { plan: [] })),
      entry(result("p", "update_plan", "p".repeat(2_000))),
    ];
    expect(microcompact(entries, 0)).toEqual({ cleared: 0, files: [] });
  });

  test("is idempotent", () => {
    const entries = [1, 2].flatMap((n) => readStep(n, 2_000));
    microcompact(entries, 0);
    expect(microcompact(entries, 0)).toEqual({ cleared: 0, files: [] });
  });
});
