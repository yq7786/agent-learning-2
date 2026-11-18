import { open } from "node:fs/promises";
import { z } from "zod";
import { defineTool } from "../types";

const TAIL_BYTES = 2_000;

export const bashStopTool = defineTool({
  name: "bash_stop",
  description:
    "Stop a background job started by bash with run_in_background, including everything it spawned. Returns the end of its output.",
  inputSchema: z.object({
    job_id: z.string().describe('Job id returned by bash, e.g. "bash_1"'),
  }),
  execute: async ({ job_id }, ctx) => {
    const job = await ctx.session.shell.stopJob(job_id);
    const ended =
      job.status === "stopped"
        ? `Stopped ${job.id}.`
        : `${job.id} had already exited with code ${job.exit}.`;
    return `${ended} Last output (${job.outputPath}):\n${await readTail(job.outputPath)}`;
  },
});

/** The last few KB only; a long-running job's log can be huge. */
async function readTail(path: string): Promise<string> {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const length = Math.min(size, TAIL_BYTES);
    const { buffer } = await file.read(Buffer.alloc(length), 0, length, size - length);
    return buffer.toString("utf8").trim() || "(no output)";
  } finally {
    await file.close();
  }
}
