import { FileTracker } from "./builtin/file-tracker";
import { ShellSession } from "./builtin/shell-session";

/** Per-session tool state: what the model has read, the shell's cwd, background jobs. */
export class ToolSession {
  readonly files = new FileTracker();
  readonly shell: ShellSession;

  constructor(cwd: string) {
    this.shell = new ShellSession(cwd);
  }

  /** Stops background jobs. Synchronous so it can run in a process "exit" handler. */
  dispose() {
    this.shell.killAll();
  }
}
