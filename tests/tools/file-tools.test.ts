import { beforeEach, describe, expect, test } from "bun:test";
import { readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { editFileTool } from "../../src/tools/builtin/edit-file";
import { readFileTool } from "../../src/tools/builtin/read-file";
import { writeFileTool } from "../../src/tools/builtin/write-file";
import type { ToolContext } from "../../src/tools/types";
import { makeCtx, makeTempDir, run } from "./helpers";

let dir: string;
let ctx: ToolContext;
beforeEach(async () => {
  dir = await makeTempDir();
  ctx = makeCtx(dir);
});

describe("read_file", () => {
  test("numbers lines and pages long files", async () => {
    const text = Array.from({ length: 30 }, (_, i) => `row ${i + 1}`).join("\n") + "\n";
    await writeFile(join(dir, "a.txt"), text);

    const first = await run(readFileTool, { path: "a.txt", limit: 10 }, ctx);
    expect(first.split("\n")[0]).toBe("     1\trow 1");
    expect(first).toContain("Showing lines 1-10 of 30. Use offset=11");

    const rest = await run(readFileTool, { path: "a.txt", offset: 21 }, ctx);
    expect(rest.split("\n")[0]).toBe("    21\trow 21");
    expect(rest).not.toContain("Showing lines");
  });

  test("refuses directories, binaries and missing files", async () => {
    await writeFile(join(dir, "bin"), Buffer.from([0x89, 0x50, 0x00, 0x01]));
    await expect(run(readFileTool, { path: "." }, ctx)).rejects.toThrow(/is a directory/);
    await expect(run(readFileTool, { path: "bin" }, ctx)).rejects.toThrow(/binary/);
    await expect(run(readFileTool, { path: "nope" }, ctx)).rejects.toThrow(/not found/);
  });
});

describe("write_file", () => {
  test("creates new files (and parent dirs) without a prior read", async () => {
    const out = await run(writeFileTool, { path: "deep/new.txt", content: "hi\n" }, ctx);
    expect(out).toContain("Created");
    expect(await readFile(join(dir, "deep/new.txt"), "utf8")).toBe("hi\n");
  });

  test("refuses to overwrite a file it has not read", async () => {
    await writeFile(join(dir, "a.txt"), "original");
    await expect(run(writeFileTool, { path: "a.txt", content: "x" }, ctx)).rejects.toThrow(
      /has not been read/
    );
    await run(readFileTool, { path: "a.txt" }, ctx);
    expect(await run(writeFileTool, { path: "a.txt", content: "x" }, ctx)).toContain("Overwrote");
  });
});

describe("edit_file", () => {
  const file = () => join(dir, "code.ts");
  beforeEach(async () => {
    await writeFile(file(), "const a = 1;\nconst b = 2;\nconst b2 = 2;\n");
  });

  test("requires a read, then replaces a unique match and shows the region", async () => {
    await expect(
      run(editFileTool, { path: "code.ts", old_string: "a = 1", new_string: "a = 10" }, ctx)
    ).rejects.toThrow(/has not been read/);

    await run(readFileTool, { path: "code.ts" }, ctx);
    const out = await run(
      editFileTool,
      { path: "code.ts", old_string: "a = 1", new_string: "a = 10" },
      ctx
    );
    expect(out).toContain("     1\tconst a = 10;");
    expect(await readFile(file(), "utf8")).toBe("const a = 10;\nconst b = 2;\nconst b2 = 2;\n");
  });

  test("consecutive edits work without re-reading", async () => {
    await run(readFileTool, { path: "code.ts" }, ctx);
    await run(editFileTool, { path: "code.ts", old_string: "a = 1", new_string: "a = 3" }, ctx);
    await run(editFileTool, { path: "code.ts", old_string: "a = 3", new_string: "a = 4" }, ctx);
    expect(await readFile(file(), "utf8")).toStartWith("const a = 4;");
  });

  test("treats $ patterns in new_string literally", async () => {
    await run(readFileTool, { path: "code.ts" }, ctx);
    await run(
      editFileTool,
      { path: "code.ts", old_string: "const a = 1;", new_string: "const a = `$&$1$$`;" },
      ctx
    );
    expect(await readFile(file(), "utf8")).toStartWith("const a = `$&$1$$`;");
  });

  test("ambiguous match needs replace_all; missing match is reported", async () => {
    await run(readFileTool, { path: "code.ts" }, ctx);
    await expect(
      run(editFileTool, { path: "code.ts", old_string: "= 2", new_string: "= 3" }, ctx)
    ).rejects.toThrow(/occurs 2 times/);
    await expect(
      run(editFileTool, { path: "code.ts", old_string: "zzz", new_string: "y" }, ctx)
    ).rejects.toThrow(/not found/);

    const out = await run(
      editFileTool,
      { path: "code.ts", old_string: "= 2", new_string: "= 3", replace_all: true },
      ctx
    );
    expect(out).toContain("2 occurrences");
    expect(await readFile(file(), "utf8")).toBe("const a = 1;\nconst b = 3;\nconst b2 = 3;\n");
  });

  test("refuses to edit a file that changed since it was read", async () => {
    await run(readFileTool, { path: "code.ts" }, ctx);
    await writeFile(file(), "changed by the user\n");
    const later = new Date(Date.now() + 5_000);
    await utimes(file(), later, later);
    await expect(
      run(editFileTool, { path: "code.ts", old_string: "changed", new_string: "x" }, ctx)
    ).rejects.toThrow(/has changed since you last read it/);
  });
});
