import { open } from "node:fs/promises";
import { z } from "zod";
import { defineTool } from "../types";

const TAIL_BYTES = 2_000;

/** 停止一个后台任务，包括它启动的所有进程 
 * 假设模型之前启动了：
 * {
    "command": "npm run dev",
    "run_in_background": true
  }
  得到：Started background job bash_1 （在 bash.ts 中的 execute 启动的）
 * 完成工作后模型可以调用：
 * {
    "job_id": "bash_1"
  }
*/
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
    return `${ended} Last output (${job.outputPath}):\n${await readTail(
      job.outputPath
    )}`;
  },
});

/** The last few KB only; a long-running job's log can be huge.
 * 因为后台任务停止或异常退出时，最重要的内容往往在日志末尾。这些信息有助于模型判断执行情况。
 */
async function readTail(path: string): Promise<string> {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const length = Math.min(size, TAIL_BYTES);
    const { buffer } = await file.read(
      Buffer.alloc(length),
      0,
      length,
      size - length
    );
    return buffer.toString("utf8").trim() || "(no output)";
  } finally {
    await file.close();
  }
}
