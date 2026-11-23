import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { defineTool } from "../types";
import { isReadOnlyCommand } from "./command-safety";
import { killGroup, SHELL_ENV, type ShellSession } from "./shell-session";

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
/** Memory cap while capturing; the registry then trims to maxResultChars. */
const MAX_CAPTURE_CHARS = 2_000_000;

export const bashTool = defineTool({
  name: "bash",
  description: `Run a command with bash. Returns stdout and stderr interleaved, followed by the exit code when it is non-zero.
The working directory starts at the project root and carries over between calls while it stays inside the project; environment and shell variables do not carry over. stdin is closed, so interactive commands fail.
Foreground commands time out after ${
    DEFAULT_TIMEOUT_MS / 1000
  }s by default (timeout_ms raises it, up to ${
    MAX_TIMEOUT_MS / 1000
  }s). For servers, watchers and other long-running commands set run_in_background instead of appending &: the call returns at once with a job id and an output file (read it with read_file or tail), you are told when the job exits, and bash_stop stops it.
Prefer read_file, glob, grep, edit_file and write_file over cat, find, grep, sed and echo redirection.`,
  inputSchema: z.object({
    command: z.string().min(1), // “npm run dev” or “ls -la“ etc.
    timeout_ms: z
      .number()
      .int()
      .min(1_000)
      .max(MAX_TIMEOUT_MS)
      .optional()
      .describe(`Foreground timeout, default ${DEFAULT_TIMEOUT_MS}`),
    run_in_background: z
      .boolean()
      .optional()
      .describe("Start as a background job and return immediately"),
  }),
  isConcurrencySafe: ({ command, run_in_background }) =>
    !run_in_background && isReadOnlyCommand(command),
  // The command's own timeout fires first and still returns partial output.
  timeoutMs: MAX_TIMEOUT_MS + 5_000,
  execute: async (
    { command, timeout_ms = DEFAULT_TIMEOUT_MS, run_in_background = false },
    ctx
  ) => {
    const shell = ctx.session.shell;
    const { cwd, note } = shell.startDir();
    const prefix = note ? `[${note}]\n` : "";
    if (run_in_background) {
      const job = shell.startJob(command, cwd);
      return `${prefix}Started background job ${job.id} (pid ${job.pid}) in ${cwd}.
Output is written to ${job.outputPath}; read it with read_file or tail. You will be told when it exits; stop it with bash_stop.`;
    }
    return (
      prefix +
      (await runForeground(command, cwd, shell, timeout_ms, ctx.signal))
    );
  },
});

/** Runs the command, then follows any `cd` it made, recorded by an EXIT trap. */
async function runForeground(
  command: string,
  cwd: string,
  shell: ShellSession,
  timeoutMs: number,
  signal: AbortSignal
): Promise<string> {
  // 既然每次命令都会启动新的 Bash 进程，怎样让 cd 的效果保留到下一次调用？
  // 一般情况下，子进程结束后，这次 cd 不会改变 Node.js 主进程的工作目录
  // 在系统临时目录里创建一个随机路径，用来记录命令执行后的工作目录
  const cwdFile = join(tmpdir(), `superagent-cwd-${randomUUID()}`);
  try {
    // Same line as the command, so bash's error messages keep its line numbers.
    // trap 可以让 Bash 在指定事件发生时执行某个命令
    // EXIT 表示 Shell 退出时触发
    // pwd -P 表示打印当前物理工作目录
    // > 把目录写入临时文件
    // SUPERAGENT_CWD_FILE：保存临时文件路径的环境变量
    const script = `trap 'pwd -P > "$SUPERAGENT_CWD_FILE"' EXIT; ${command}`;
    const output = await runCommand(
      script,
      cwd,
      { SUPERAGENT_CWD_FILE: cwdFile },
      timeoutMs,
      signal
    );
    const after = (await readFile(cwdFile, "utf8").catch(() => "")).trim();
    // 如果目录发生变化，就调用 shell.chdir(after)，更新会话状态
    return after && after !== cwd
      ? `${output}\n[${shell.chdir(after)}]`
      : output;
  } finally {
    await rm(cwdFile, { force: true });
  }
}

/** 为什么前台用 CaptureBuffer，后台用文件：
 * 因为前台命令会等待执行结束并返回输出，前台命令的执行时间有上限,而且 CaptureBuffer 自己有内存收集限制
 * 而后台命令可能运行几个小时，需要持续保存日志，不能一直占用内存
 *
 * 为什么前台使用 child.on("close") 和 child.on("error")，后台却使用 child.on("exit")：
 * 事件	     触发条件	                          核心意义
 * exit	   子进程已经退出	                  进程结束了，但 stdout/stderr 不一定全部关闭
 * close	子进程结束且相关 stdio 流已关闭     可以把这一轮子进程及标准流的收尾视为完成
 * error	子进程启动失败、终止失败等	        子进程管理操作发生错误，不等同于命令退出码非零
 *
 * Node.js 官方文档明确说明，close 会在 exit 之后触发；如果子进程启动失败，则会在 error 之后触发 close
 *
 * 前台需要收集所有 stdout/stderr 输出，它必须尽量等到标准流都关闭后，再构建结果，所以用 close；
 */
function runCommand(
  script: string,
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
  signal: AbortSignal
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", ["-c", script], {
      cwd,
      detached: true, // own process group, so a kill reaches everything it started
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...SHELL_ENV, ...env },
    });
    const output = new CaptureBuffer(MAX_CAPTURE_CHARS);
    child.stdout
      .setEncoding("utf8")
      .on("data", (s: string) => output.append(s));
    child.stderr
      .setEncoding("utf8")
      .on("data", (s: string) => output.append(s));

    const kill = () => killGroup(child.pid!, "SIGKILL");
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    signal.addEventListener("abort", kill, { once: true });

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
      // 当子进程启动失败并触发 error 时，后面还会触发 close，所以不需要在这里处理 removeEventListener
    });
    child.on("close", (code, killedBy) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", kill);
      if (signal.aborted && !timedOut) return reject(signal.reason);

      let text = output.toString() || "(no output)";
      if (timedOut)
        text += `\n[Timed out after ${timeoutMs}ms; the command was killed. Use run_in_background for long-running commands.]`;
      // 非零退出码在这里不会自动导致 Promise reject 而是作为文本放在返回值中，这是该工具的一项设计选择。
      else if (code !== 0) text += `\n[Exit code: ${code ?? killedBy}]`;
      resolve(text);
    });
  });
}

/** Keeps the first and last `max / 2` chars of an unbounded stream.
 * 实际上支持最多 1.5 倍 max 的字符 tail 有可能最多是 max 个字符
 */
class CaptureBuffer {
  private head = "";
  private tail = "";
  private dropped = 0;
  constructor(private readonly max: number) {}

  append(s: string) {
    const half = this.max / 2;
    if (this.head.length < half) {
      const room = half - this.head.length;
      this.head += s.slice(0, room);
      s = s.slice(room);
    }
    this.tail += s;
    if (this.tail.length > this.max) {
      this.dropped += this.tail.length - half;
      this.tail = this.tail.slice(-half);
    }
  }

  toString(): string {
    if (this.dropped === 0) return this.head + this.tail;
    return `${this.head}\n... [${this.dropped} chars dropped while capturing] ...\n${this.tail}`;
  }
}
