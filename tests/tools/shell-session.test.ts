import { beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { bashTool } from "../../src/tools/builtin/bash";
import { bashStopTool } from "../../src/tools/builtin/bash-stop";
import type { ToolContext } from "../../src/tools/types";
import { makeCtx, makeTempDir, run, waitFor } from "./helpers";

let dir: string;
let ctx: ToolContext;
const bash = (command: string, extra: { run_in_background?: boolean } = {}) =>
  run(bashTool, { command, ...extra }, ctx);

beforeEach(async () => {
  dir = await makeTempDir();
  await mkdir(join(dir, "sub"));
  ctx = makeCtx(dir);
});

describe("bash cwd", () => {
  test("a cd inside the project carries over to the next call", async () => {
    expect(await bash("cd sub")).toContain(`[cwd is now ${join(dir, "sub")}]`);
    expect((await bash("pwd")).trim()).toBe(join(dir, "sub"));
  });

  test("keeps the exit code of a command that also changed directory", async () => {
    const out = await bash("cd sub && exit 4");
    expect(out).toContain("[Exit code: 4]");
    expect(ctx.session.shell.cwd).toBe(join(dir, "sub"));
  });

  test("a cd outside the project resets to the root", async () => {
    expect(await bash("cd /")).toContain(`Shell cwd was reset to ${dir}`);
    expect((await bash("pwd")).trim()).toBe(dir);
  });

  test("environment variables don't carry over", async () => {
    await bash("export FOO=bar");
    expect((await bash('echo "[$FOO]"')).trim()).toBe("[]");
  });

  test("falls back to the root when the cwd was deleted", async () => {
    await bash("cd sub");
    await rm(join(dir, "sub"), { recursive: true });
    const out = await bash("pwd");
    expect(out).toContain("no longer exists");
    expect(out.trim().split("\n").at(-1)).toBe(dir);
  });
});

describe("background jobs", () => {
  const outputPath = (started: string) =>
    started.match(/Output is written to (\S+);/)![1]!;

  test("run in the shell cwd, write to a file, and report their exit", async () => {
    await bash("cd sub");
    const started = await bash("pwd; sleep 0.2; echo done", { run_in_background: true });
    expect(started).toContain("Started background job bash_1");

    const [notice] = await waitFor(() => {
      const notices = ctx.session.shell.drainNotices();
      return notices.length > 0 && notices;
    });
    expect(notice).toContain("bash_1");
    expect(notice).toContain("exited with code 0");
    expect(await readFile(outputPath(started), "utf8")).toBe(
      `${join(dir, "sub")}\ndone\n\n[bash_1 exited with code 0]\n`
    );
  });

  test("bash_stop kills the job without a notice and returns its output", async () => {
    const started = await bash("echo started; sleep 30", { run_in_background: true });
    await waitFor(async () => (await readFile(outputPath(started), "utf8")).includes("started"));

    const out = await run(bashStopTool, { job_id: "bash_1" }, ctx);
    expect(out).toStartWith("Stopped bash_1.");
    expect(out).toContain("started");
    expect(ctx.session.shell.drainNotices()).toEqual([]);
  });

  test("bash_stop escalates to SIGKILL when the job ignores SIGTERM", async () => {
    const started = await bash("trap '' TERM; echo started; sleep 30", { run_in_background: true });
    await waitFor(async () => (await readFile(outputPath(started), "utf8")).includes("started"));

    const t0 = Date.now();
    expect(await run(bashStopTool, { job_id: "bash_1" }, ctx)).toStartWith("Stopped bash_1.");
    expect(Date.now() - t0).toBeLessThan(4_000);
  });

  test("bash_stop on an unknown id lists the jobs", async () => {
    await bash("true", { run_in_background: true });
    await expect(run(bashStopTool, { job_id: "bash_9" }, ctx)).rejects.toThrow("Jobs: bash_1");
  });

  test("reset (switching conversations) stops jobs, drops notices and returns to the root", async () => {
    await bash("cd sub");
    await bash("true", { run_in_background: true });
    await waitFor(() => (ctx.session.shell as any).notices.length > 0);
    const started = await bash("sleep 30", { run_in_background: true });

    expect(await ctx.session.reset()).toEqual(["bash_2 (sleep 30)"]);
    expect(await readFile(outputPath(started), "utf8")).toContain("[bash_2 stopped]");
    expect(ctx.session.shell.drainNotices()).toEqual([]);
    expect(ctx.session.shell.cwd).toBe(dir);
  });

  test("disposing the session kills running jobs", async () => {
    const started = await bash("sleep 30", { run_in_background: true });
    ctx.session.dispose();
    await waitFor(async () =>
      (await readFile(outputPath(started), "utf8")).includes("[bash_1 stopped]")
    );
  });
});
