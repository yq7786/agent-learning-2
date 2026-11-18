/**
 * Plain inspection commands with no write flags, so they can run in parallel.
 * Erring towards false only costs parallelism; a wrong true would let a write
 * overlap other reads, so anything unrecognised is false. `cd` is deliberately
 * absent: it changes the shell's cwd for every later call.
 */
const READ_ONLY_COMMANDS = new Set([
  "ls", "pwd", "cat", "head", "tail", "wc", "grep", "which", "stat", "du",
  "df", "diff", "basename", "dirname", "realpath", "echo", "printf", "tr",
  "cut", "nl",
]);
const READ_ONLY_GIT = new Set([
  "status", "log", "diff", "show", "rev-parse", "ls-files", "blame", "describe",
]);
const FIND_ACTIONS = /^-(delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)$/;

export function isReadOnlyCommand(command: string): boolean {
  // Redirection, substitution and process substitution can hide writes.
  if (/[>`]|\$\(|<\(/.test(command)) return false;
  const segments = command.split(/&&|\|\||[|;\n]/);
  // A lone & left after splitting off && means a background job.
  if (segments.some((s) => s.includes("&"))) return false;

  return segments.every((segment) => {
    const [cmd, ...args] = segment.trim().split(/\s+/);
    if (!cmd) return true;
    if (READ_ONLY_COMMANDS.has(cmd)) return true;
    if (cmd === "rg") return !args.some((a) => a.startsWith("--pre"));
    if (cmd === "find") return !args.some((a) => FIND_ACTIONS.test(a));
    if (cmd === "git")
      return (
        READ_ONLY_GIT.has(args[0] ?? "") &&
        !args.some((a) => a.startsWith("--output"))
      );
    return false;
  });
}
