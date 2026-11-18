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

/** Keeps pagers and credential prompts from hanging a command that has no terminal. */
export const SHELL_ENV = { PAGER: "cat", GIT_PAGER: "cat", GIT_TERMINAL_PROMPT: "0" };

const STOP_GRACE_MS = 2_000;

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
  exited: Promise<void>;
}

/**
 * Shell state that outlives a single bash call: the working directory, which
 * carries over between calls while it stays inside the project, and background
 * jobs, which run until they exit, are stopped, or the session ends.
 */
export class ShellSession {
  /** Physical paths, as `pwd -P` prints them. */
  readonly root: string;
  cwd: string;
  private jobs = new Map<string, JobRecord>();
  private notices: string[] = [];
  private nextId = 1;
  private jobsDir?: string;

  constructor(root: string) {
    this.root = realpathSync(root);
    this.cwd = this.root;
  }

  /** Follows a `cd` the last command made. Returns a note for the model. */
  chdir(dir: string): string {
    if (dir === this.root || dir.startsWith(this.root + sep)) {
      this.cwd = dir;
      return `cwd is now ${dir}`;
    }
    this.cwd = this.root;
    return `Shell cwd was reset to ${this.root}; directories outside the project don't carry over.`;
  }

  /** The cwd to start the next command in; falls back to the root if it was deleted. */
  startDir(): { cwd: string; note?: string } {
    if (existsSync(this.cwd)) return { cwd: this.cwd };
    const gone = this.cwd;
    this.cwd = this.root;
    return { cwd: this.root, note: `${gone} no longer exists; shell cwd was reset to ${this.root}.` };
  }

  /** Output goes straight to a file, so the job keeps running between steps. */
  startJob(command: string, cwd: string): BackgroundJob {
    const id = `bash_${this.nextId++}`;
    this.jobsDir ??= mkdtempSync(join(tmpdir(), "superagent-jobs-"));
    const outputPath = join(this.jobsDir, `${id}.log`);
    const fd = openSync(outputPath, "a");
    const child = (() => {
      try {
        return spawn("bash", ["-c", command], {
          cwd,
          detached: true, // own process group, so stopping reaches everything it started
          stdio: ["ignore", fd, fd],
          env: { ...process.env, ...SHELL_ENV },
        });
      } finally {
        closeSync(fd);
      }
    })();
    child.once("error", () => {}); // reported through the missing pid below
    if (child.pid === undefined) throw new Error(`Failed to start: ${command}`);
    // The REPL keeps the process alive; a job alone shouldn't.
    child.unref();

    let markExited!: () => void;
    const job: JobRecord = {
      id,
      command,
      pid: child.pid,
      outputPath,
      status: "running",
      exited: new Promise((resolve) => (markExited = resolve)),
    };
    child.on("exit", (code, signal) => {
      job.exit = code ?? signal ?? undefined;
      if (job.status === "stopped") {
        appendFileSync(outputPath, `\n[${id} stopped]\n`);
      } else {
        job.status = "exited";
        appendFileSync(outputPath, `\n[${id} exited with code ${job.exit}]\n`);
        this.notices.push(
          `Background job ${id} (\`${brief(command)}\`) exited with code ${job.exit}. Output: ${outputPath}`
        );
      }
      markExited();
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
        `No background job "${id}". ${ids.length ? `Jobs: ${ids.join(", ")}` : "No jobs were started."}`
      );
    }
    if (job.status !== "running") return job;

    job.status = "stopped"; // before the kill, so the exit isn't reported as a notice
    killGroup(job.pid, "SIGTERM");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const graceOver = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), STOP_GRACE_MS);
    });
    const stubborn = await Promise.race([job.exited.then(() => false), graceOver]);
    clearTimeout(timer);
    if (stubborn) {
      killGroup(job.pid, "SIGKILL");
      await job.exited;
    }
    return job;
  }

  /** Job exits the model hasn't been told about yet. */
  drainNotices(): string[] {
    return this.notices.splice(0);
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

export function killGroup(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pid, signal);
  } catch {} // already gone
}

function brief(command: string): string {
  const line = command.split("\n")[0]!;
  return line.length > 60 ? `${line.slice(0, 57)}...` : line;
}
