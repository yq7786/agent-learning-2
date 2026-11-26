// 管理工作目录和后台进程
import { spawn } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

/** Keeps pagers and credential prompts from hanging a command that has no terminal.
 * 这三个环境变量是为了避免非交互式命令卡住，程序在后台帮你跑命令时，会把这三项塞进那个命令的环境里，
 * 目的是：别让命令停下来等人按键盘
 *
 * PAGER：很多程序（man、部分 git）默认用分页器（常见是 less）一页页显示长文本，并等你按 q 才退出。
 * 改成 cat 后，内容直接全部打印出来，然后结束。
 * GIT_PAGER：同上。Git 自己优先看这个，再看 PAGER。git log、git diff 这类命令同样直接把结果打完就结束。
 * GIT_TERMINAL_PROMPT：告诉 Git：不要在终端里问用户名或密码。缺凭证就立刻失败，而不是一直停在那里等输入。
 */
export const SHELL_ENV = {
  PAGER: "cat",
  GIT_PAGER: "cat",
  GIT_TERMINAL_PROMPT: "0",
};

const STOP_GRACE_MS = 2_000;

/* 后台任务的记录，比如：
{
  id: "bash_1",
  command: "npm run dev",
  pid: 12345,
  outputPath: "/tmp/superagent-jobs-xxx/bash_1.log",
  status: "exited",
  exit: 0
}
exit 值	含义
0	通常表示进程正常完成
1	通常表示发生了某种错误
127	在常见的 Unix shell 约定中，通常表示命令未找到
"SIGTERM"	进程收到终止信号
"SIGKILL"	进程收到强制终止信号
*/
export interface BackgroundJob {
  id: string;
  command: string;
  pid: number;
  outputPath: string;
  status: "running" | "exited" | "stopped";
  /** Exit code, or the signal that ended it. */
  exit?: number | string;
}

interface JobRecord extends BackgroundJob {
  // 这个 Promise 的作用非常关键：让其他函数能够等待后台进程真正退出
  // 刚创建时，它是：pending，当执行：resolve(); 它就会变成：fulfilled（已完成）
  // 后台任务退出时，这个 Promise 会变成 resolved
  exited: Promise<void>;
}

/**
 * Shell state that outlives a single bash call: the working directory, which
 * carries over between calls while it stays inside the project, and background
 * jobs, which run until they exit, are stopped, or the session ends.
 */
export class ShellSession {
  /** Physical paths, as `pwd -P` prints them. */
  readonly root: string; // 项目根目录
  cwd: string; // 当前会话的工作目录
  private jobs = new Map<string, JobRecord>(); // 后台任务的记录
  private notices: string[] = []; // 保存待通知的任务退出消息，比如：“Background job bash_1 (npm run dev) exited with code 0. Output: /tmp/superagent-jobs-xxx/bash_1.log”
  private nextId = 1; // 用于生成任务 ID
  private jobsDir?: string; // 后台任务的输出目录，比如：/tmp/superagent-jobs-xxx

  constructor(root: string) {
    this.root = realpathSync(root); // 确保是绝对路径
    this.cwd = this.root;
  }

  /** Follows a `cd` the last command made. Returns a note for the model.
   * 判断目标目录是否位于项目根目录内，如果是，则更新当前工作目录
   * 否则，重置为项目根目录
   * 注意，它只是规定项目外的当前目录状态不延续到下一次 Bash 工具调用，并不等于禁止 Bash 命令访问项目外的路径
   */
  chdir(dir: string): string {
    // sep 是平台特定的文件分隔符，比如 Windows 是 \，Linux 是 /
    if (dir === this.root || dir.startsWith(this.root + sep)) {
      this.cwd = dir;
      return `cwd is now ${dir}`;
    }
    this.cwd = this.root;
    return `Shell cwd was reset to ${this.root}; directories outside the project don't carry over.`;
  }

  /** The cwd to start the next command in; falls back to the root if it was deleted.
   * 决定下次 Bash 从哪里启动
   */
  startDir(): { cwd: string; note?: string } {
    if (existsSync(this.cwd)) return { cwd: this.cwd };
    const gone = this.cwd;
    this.cwd = this.root;
    return {
      cwd: this.root,
      note: `${gone} no longer exists; shell cwd was reset to ${this.root}.`,
    };
  }

  /** 启动后台任务
   * Output goes straight to a file, so the job keeps running between steps. */
  startJob(command: string, cwd: string): BackgroundJob {
    const id = `bash_${this.nextId++}`;
    // ??: 只有 jobsDir 为 null 或 undefined 时，才创建新的临时目录。
    this.jobsDir ??= mkdtempSync(join(tmpdir(), "superagent-jobs-"));
    const outputPath = join(this.jobsDir, `${id}.log`);
    // "a" 是打开方式，意思是 append（追加）：文件不存在就新建；已经有内容就接到末尾，不会把旧内容清掉
    // 返回值 fd 是 file descriptor（文件描述符），一个很小的整数，比如 3、4。它不是文件内容，
    // 而是操作系统给这次「已打开的文件」发的门牌号。之后写文件时，用这个号就能找到那个文件
    const fd = openSync(outputPath, "a");
    const child = (() => {
      try {
        return spawn("bash", ["-c", command], {
          cwd, // 效果相当于先 cd 到那个目录，再执行 bash -c command
          detached: true, // own process group, so stopping reaches everything it started
          // 输出进日志文件，不经过连到父进程的 pipe。后两项都指向同一个 fd，所以正常输出和报错都写进同一份 .log
          // 也是为了不让后台任务的输出干扰父进程（比如 SuperAgent 的 REPL 界面）
          stdio: ["ignore", fd, fd],
          env: { ...process.env, ...SHELL_ENV },
        });
      } finally {
        closeSync(fd);
      }
    })(); // child 不是函数。因为这一对括号已经把箭头函数当场调用完了，赋给 child 的是它的返回值：一个代表「已经启动的子进程」的对象

    // Node 有一条硬规则："error" 事件如果没有任何监听函数，整个程序会因此崩溃。
    // 所以这里先挂一个空监听，把这次启动失败的事件接住，比如进程根本没启动起来，比如找不到 bash
    // 失败本身靠下一行汇报。进程没真正启动时，child.pid 是 undefined
    // 如果 bash 启动成功了，之后的 error，比如程序跑到一半出错了， 是在 child.on("exit"）里捕获的
    child.once("error", () => {});
    if (child.pid === undefined) throw new Error(`Failed to start: ${command}`);
    // The REPL keeps the process alive; a job alone shouldn't.
    // 它允许 Node.js 在其他条件满足时，不因为这个子进程引用而必须保持主进程运行
    // 结合：detached: true ，可以使后台任务相对独立地运行
    // 我们写的 SuperAgent 自己是个长驻进程，REPL / agent 循环才是该把它留住的东西，
    // 而后台任务 npm run dev、sleep 30 这种后台任务不该有这个资格
    child.unref();

    let markExited!: () => void;
    const job: JobRecord = {
      id,
      command,
      pid: child.pid,
      outputPath,
      status: "running",
      // 当我们创建一个 Promise 时，JavaScript 会立刻执行传进去的这个函数
      // 这里仅仅是把 resolve 函数保存起来，并没有调用它
      // resolve：JavaScript 创建 Promise 时提供的函数，已经有值
      // markExited：我们自己声明的变量，此时还没有值
      // 这样就可以手动控制 Promise 的完成时机
      exited: new Promise((resolve) => (markExited = resolve)),
    };
    // 注册退出事件
    child.on("exit", (code, signal) => {
      job.exit = code ?? signal ?? undefined;
      // 如果是通过 bash_stop 主动停止，不会按自然结束的方式产生新通知
      if (job.status === "stopped") {
        appendFileSync(outputPath, `\n[${id} stopped]\n`);
      } else {
        // 如果是自然退出
        job.status = "exited";
        appendFileSync(outputPath, `\n[${id} exited with code ${job.exit}]\n`);
        this.notices.push(
          `Background job ${id} (\`${brief(command)}\`) exited with code ${
            job.exit
          }. Output: ${outputPath}`
        );
      }
      markExited(); // 调用 resolve 函数，让 Promise 变成 fulfilled
    });
    this.jobs.set(id, job);
    return job;
  }

  /** SIGTERM, then SIGKILL if it hasn't exited after a grace period. */
  async stopJob(id: string): Promise<BackgroundJob> {
    const job = this.jobs.get(id);
    if (!job) {
      const ids = [...this.jobs.keys()];
      throw new Error(
        `No background job "${id}". ${
          ids.length ? `Jobs: ${ids.join(", ")}` : "No jobs were started."
        }`
      );
    }
    if (job.status !== "running") return job;

    job.status = "stopped"; // before the kill, so the exit isn't reported as a notice
    // 先发送 SIGTERM，请求进程终止，这是软终止，进程有机会把文件写完、关掉数据库连接，然后退出
    killGroup(job.pid, "SIGTERM");
    let timer: ReturnType<typeof setTimeout> | undefined;
    // 随后最多等待 2 秒
    const graceOver = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), STOP_GRACE_MS);
    });
    // 2秒后，如果进程还没退出，就发送 SIGKILL，强制终止
    // Promise.race：同时等待两个 Promise，哪个先完成，就返回哪个的值
    const stubborn = await Promise.race([
      job.exited.then(() => false), // 如果后台任务已经退出，就返回 false
      graceOver, // 如果 2 秒后还没退出，就返回 true
    ]);
    // 如果进程 0.1 秒就死了，那个 2 秒闹钟还没响，清掉它，避免它以后无意义地再兑现一次
    // 闹钟已经响过也没关系，清一个响过的定时器是空操作
    clearTimeout(timer);
    if (stubborn) {
      // SIGKILL 的意思是强制终止。进程拦不住这一声，也来不及做清理。内核直接把这个进程拆掉
      // 它紧接着就会触发 child.on("exit")
      killGroup(job.pid, "SIGKILL");
      await job.exited; // 等下它退出，确认它真的没了。这样做的目的就是让它有机会把日志写完
    }
    return job;
  }

  /**
   * For a different conversation, which knows nothing of this one's jobs or
   * `cd`s: stops running jobs, drops pending notices, goes back to the root.
   * Returns the stopped jobs, described.
   */
  async reset(): Promise<string[]> {
    const running = [...this.jobs.values()].filter((j) => j.status === "running");
    await Promise.all(running.map((j) => this.stopJob(j.id)));
    this.notices = [];
    this.cwd = this.root;
    return running.map((j) => `${j.id} (${brief(j.command)})`);
  }

  /** Job exits the model hasn't been told about yet. */
  drainNotices(): string[] {
    return this.notices.splice(0); //取出数组里的所有元素，同时清空原数组
  }

  /** Synchronous so it can run in a process "exit" handler. */
  killAll() {
    for (const job of this.jobs.values()) {
      if (job.status !== "running") continue;
      job.status = "stopped";
      killGroup(job.pid, "SIGKILL");
    }
  }
}

/** 为什么 PID 前面有负号？可以针对对应的进程组发送信号
 * process.kill(12345, "SIGTERM") 只打中 12345 这一个进程
 * process.kill(-12345, "SIGTERM") 打中以 12345 为组长的整组进程
 * 后台任务启动时用了 detached: true
 * bash 是组长，它再拉起来的 npm、node 都在这一组里
 * 停任务要整组一起停，不然组长死了，孙子进程还在跑
 */
export function killGroup(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pid, signal);
  } catch {} // already gone
}

// 避免后台任务退出通知中出现特别长的命令字符串
function brief(command: string): string {
  const line = command.split("\n")[0]!;
  return line.length > 60 ? `${line.slice(0, 57)}...` : line;
}
