import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { defineTool } from "../types";

export const writeFileTool = defineTool({
  name: "write_file",
  description:
    "Create a file, or overwrite an existing one, with the given content. Missing parent directories are created. To change part of an existing file use edit_file instead. Overwriting an existing file requires reading it first.",
  inputSchema: z.object({
    path: z.string().describe("Absolute path, or relative to the working directory"),
    content: z.string().describe("The complete new file content"),
  }),
  execute: async ({ path, content }, ctx) => {
    const abs = resolve(ctx.cwd, path);
    const existing = await stat(abs).catch(() => null);
    if (existing?.isDirectory()) throw new Error(`${abs} is a directory.`);
    if (existing) await ctx.session.files.assertFresh(abs);

    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
    await ctx.session.files.markSeen(abs);
    const lines = content.split("\n").length;
    return `${existing ? "Overwrote" : "Created"} ${abs} (${lines} lines).`;
  },
});
