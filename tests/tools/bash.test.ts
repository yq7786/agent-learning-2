import { describe, expect, test } from "bun:test";
import { bashTool } from "../../src/tools/builtin/bash";
import { isReadOnlyCommand } from "../../src/tools/builtin/command-safety";
import { makeCtx, makeTempDir, run } from "./helpers";

describe("isReadOnlyCommand", () => {
  test.each([
    "ls -la",
    "cat package.json | head -20",
    "git status && git log --oneline -5",
    "rg TODO src | wc -l",
    "find . -name '*.ts'",
    "pwd; echo done",
  ])("read-only: %s", (cmd) => expect(isReadOnlyCommand(cmd)).toBe(true));

  test.each([
    "rm -rf dist",
    "echo hi > out.txt",
    "ls 2>&1",
    "cat $(which node)",
    "find . -name '*.tmp' -delete",
    "git commit -m x",
    "git -C repo status",
    "git diff --output=patch.diff",
    "rg --pre ./script foo",
    "sleep 10 &",
    "npm test",
    "FOO=1 ls",
    "cd src && ls",
  ])("not read-only: %s", (cmd) => expect(isReadOnlyCommand(cmd)).toBe(false));
});

describe("bash", () => {
  test("interleaves stdout/stderr and reports non-zero exit codes", async () => {
    const ctx = makeCtx(await makeTempDir());
    const out = await run(bashTool, { command: "echo out; echo err >&2; exit 3" }, ctx);
    expect(out).toContain("out");
    expect(out).toContain("err");
    expect(out).toEndWith("[Exit code: 3]");
  });

  test("runs in the working directory", async () => {
    const dir = await makeTempDir();
    expect((await run(bashTool, { command: "pwd" }, makeCtx(dir))).trim()).toBe(dir);
  });

  test("timeout kills the whole process group and keeps partial output", async () => {
    const ctx = makeCtx(await makeTempDir());
    const started = Date.now();
    const out = await run(
      bashTool,
      { command: "echo STARTED; sleep 30 & sleep 31; echo FINISHED", timeout_ms: 1_000 },
      ctx
    );
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(out).toContain("STARTED");
    expect(out).not.toContain("FINISHED");
    expect(out).toContain("Timed out after 1000ms");
  });

  test("aborting the step kills the command", async () => {
    const controller = new AbortController();
    const ctx = { ...makeCtx(await makeTempDir()), signal: controller.signal };
    const pending = run(bashTool, { command: "sleep 30" }, ctx);
    setTimeout(() => controller.abort(new Error("cancelled")), 100);
    await expect(pending).rejects.toThrow("cancelled");
  });
});
