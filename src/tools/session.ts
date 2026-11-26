import { FileTracker } from "./builtin/file-tracker";
import { ShellSession } from "./builtin/shell-session";

/** Per-session tool state: what the model has read, the shell's cwd, background jobs.
 * 它记住两件事：模型读过哪些文件，以及 shell 现在在哪个目录、有哪些后台命令。
 */
export class ToolSession {
  readonly files = new FileTracker();
  readonly shell: ShellSession;

  constructor(cwd: string) {
    this.shell = new ShellSession(cwd);
  }

  /** Starts over for a different conversation, as a new process would. Returns the stopped jobs. */
  async reset(): Promise<string[]> {
    this.files.clear();
    return this.shell.reset();
  }

  /** Stops background jobs. Synchronous so it can run in a process "exit" handler. */
  dispose() {
    this.shell.killAll();
  }
}
