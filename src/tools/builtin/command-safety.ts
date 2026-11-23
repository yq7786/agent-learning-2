/**
 * Plain inspection commands with no write flags, so they can run in parallel.
 * Erring towards false only costs parallelism; a wrong true would let a write
 * overlap other reads, so anything unrecognised is false. `cd` is deliberately
 * absent: it changes the shell's cwd for every later call.
 */
const READ_ONLY_COMMANDS = new Set([
  "ls",
  "pwd",
  "cat",
  "head",
  "tail",
  "wc",
  "grep",
  "which",
  "stat",
  "du",
  "df",
  "diff",
  "basename",
  "dirname",
  "realpath",
  "echo",
  "printf",
  "tr",
  "cut",
  "nl",
]);
const READ_ONLY_GIT = new Set([
  "status",
  "log",
  "diff",
  "show",
  "rev-parse",
  "ls-files",
  "blame",
  "describe",
]);
const FIND_ACTIONS = /^-(delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)$/;

export function isReadOnlyCommand(command: string): boolean {
  /** Redirection, substitution and process substitution can hide writes.
   * 第一步：排除特殊 Shell 语法
   *  > 重定向:  echo "Hello, $USER!" > output.txt 会写入文件
   *  $() 变量替换: echo $(touch test.txt) 会创建文件
   *  <( 进程替换: echo $(< test.txt)
   */
  if (/[>`]|\$\(|<\(/.test(command)) return false;
  // 第二步：拆分组合命令
  // 比如： pwd && ls | head -n 10 会被拆分为：
  // ["pwd", "ls", "head -n 10"]
  const segments = command.split(/&&|\|\||[|;\n]/);
  // A lone & left after splitting off && means a background job.
  // 排除包含后台执行操作符 & 的情况
  // cmd1 && cmd2 表示前一条成功才跑后一条，两条都在前台
  // cmd1 & 或 cmd1 & cmd2 表示把 cmd1 放到后台，shell 不必等它结束就可以继续
  if (segments.some((s) => s.includes("&"))) return false;

  return segments.every((segment) => {
    const [cmd, ...args] = segment.trim().split(/\s+/); //\s 匹配任意空白字符（空格、\t、\n、\r 等）。\s+ 匹配一个或多个空白字符。
    if (!cmd) return true;
    if (READ_ONLY_COMMANDS.has(cmd)) return true;
    // rg 支持 --pre 参数，会在搜索前对每个文件跑一条预处理命令，那条命令可以写文件，所以带它就不算只读
    if (cmd === "rg") return !args.some((a) => a.startsWith("--pre"));
    if (cmd === "find") return !args.some((a) => FIND_ACTIONS.test(a));
    if (cmd === "git")
      // 所有参数都不能以 --output 开头。
      // 比如：git diff --output=patch.txt 会把 diff 写进文件
      return (
        READ_ONLY_GIT.has(args[0] ?? "") &&
        !args.some((a) => a.startsWith("--output"))
      );
    return false;
  });
}
