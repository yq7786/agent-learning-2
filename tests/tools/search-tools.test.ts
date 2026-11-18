import { beforeAll, describe, expect, test } from "bun:test";
import { mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { globTool } from "../../src/tools/builtin/glob";
import { grepTool } from "../../src/tools/builtin/grep";
import type { ToolContext } from "../../src/tools/types";
import { makeCtx, makeTempDir, run } from "./helpers";

let dir: string;
let ctx: ToolContext;

beforeAll(async () => {
  dir = await makeTempDir();
  ctx = makeCtx(dir);
  await mkdir(join(dir, ".git"));
  await mkdir(join(dir, "src/agent"), { recursive: true });
  await mkdir(join(dir, "node_modules/pkg"), { recursive: true });
  await writeFile(join(dir, ".gitignore"), "node_modules\n");
  await writeFile(join(dir, ".git/config"), "needle\n");
  await writeFile(join(dir, "node_modules/pkg/index.ts"), "needle\n");
  await writeFile(join(dir, "src/index.ts"), "import x\n// needle one\n");
  await writeFile(join(dir, "src/agent/loop.ts"), "Needle two\nneedle three\n");
  await writeFile(join(dir, "README.md"), "no match here\n");
  // loop.ts is the most recently modified
  const old = new Date(Date.now() - 60_000);
  await utimes(join(dir, "src/index.ts"), old, old);
});

describe("glob", () => {
  test("matches relative to path, newest first, skipping .git and .gitignore", async () => {
    expect(await run(globTool, { pattern: "**/*.ts" }, ctx)).toBe(
      "src/agent/loop.ts\nsrc/index.ts"
    );
    expect(await run(globTool, { pattern: "agent/*.ts", path: "src" }, ctx)).toBe(
      "src/agent/loop.ts"
    );
  });

  test("a pattern without / matches at any depth", async () => {
    expect(await run(globTool, { pattern: "*.md" }, ctx)).toBe("README.md");
  });

  test("reports no matches and bad directories", async () => {
    expect(await run(globTool, { pattern: "*.py" }, ctx)).toContain("No files match");
    await expect(run(globTool, { pattern: "*", path: "nope" }, ctx)).rejects.toThrow(
      /Not a directory/
    );
  });
});

describe("grep", () => {
  test("content mode: path:line:text, sorted, skipping ignored files", async () => {
    expect(await run(grepTool, { pattern: "needle" }, ctx)).toBe(
      "src/agent/loop.ts:2:needle three\nsrc/index.ts:2:// needle one"
    );
  });

  test("ignore_case, glob filter and count mode", async () => {
    expect(
      await run(grepTool, { pattern: "needle", ignore_case: true, output_mode: "count" }, ctx)
    ).toBe("src/agent/loop.ts:2\nsrc/index.ts:1");
    expect(
      await run(grepTool, { pattern: "needle", glob: "index.*", output_mode: "files_with_matches" }, ctx)
    ).toBe("src/index.ts");
  });

  test("head_limit stops early and says so", async () => {
    const out = await run(grepTool, { pattern: "needle", ignore_case: true, head_limit: 1 }, ctx);
    expect(out.split("\n")[0]).toBe("src/agent/loop.ts:1:Needle two");
    expect(out).toContain("head_limit=1");
  });

  test("no matches is a normal result; a bad regex is an error", async () => {
    expect(await run(grepTool, { pattern: "zzz" }, ctx)).toContain("No matches");
    await expect(run(grepTool, { pattern: "(" }, ctx)).rejects.toThrow(/rg failed/);
  });
});
