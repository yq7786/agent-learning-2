import { spawn } from "node:child_process";
import { relative, resolve } from "node:path";
import { createInterface } from "node:readline";

// 用来缓存寻找 rg 程序路径的结果
let rgPathPromise: Promise<string> | undefined;

/** 寻找 rg 程序路径
 * The rg bundled through npm (pinned version, known flags), else whatever is
 * on PATH. Imported lazily: @vscode/ripgrep throws at import time on a
 * platform without a prebuilt binary, and that must not take the agent down.
 */
function rgPath(): Promise<string> {
  // ??= 是 JavaScript 的空值合并赋值运算符。 if (rgPathPromise === null || rgPathPromise === undefined) { rgPathPromise = somePromise; }
  return (rgPathPromise ??= (async () => {
    try {
      return (await import("@vscode/ripgrep")).rgPath;
    } catch {
      const system = Bun.which("rg");
      if (system) return system;
      throw new Error(
        "ripgrep (rg) is not available. Run `bun install`, or install it (e.g. `brew install ripgrep`)."
      );
    }
  })());
}

/* --hidden 搜索隐藏文件和目录，例如 .env，但仍然遵守通常的忽略规则。
   --color never：禁止在终端输出中插入颜色控制字符，方便程序解析。
* Excludes .git even with --hidden. Put last: later globs take precedence.  把排除 .git 的规则放到最后，因为后面的 glob 规则优先级更高。
*/
export const RG_COMMON_ARGS = ["--hidden", "--color", "never"];
export const RG_EXCLUDE_GIT = ["--glob", "!.git"];

/**
 * Runs rg and collects stdout lines, stopping (and killing rg) after `limit`.
 * Exit code 1 means "no matches"; 2 with output means some files couldn't be read.
 */
export async function runRg(
  args: string[],
  opts: { cwd: string; signal: AbortSignal; limit: number }
): Promise<{ lines: string[]; truncated: boolean }> {
  const rg = await rgPath();
  return new Promise((resolvePromise, reject) => {
    const child = spawn(rg, args, {
      cwd: opts.cwd,
      signal: opts.signal,
      stdio: ["ignore", "pipe", "pipe"], // stdin: ignore 则不向 rg 输入内容
    });
    const lines: string[] = [];
    let stderr = "";
    let truncated = false;

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      // readline may still emit the rest of the current chunk after close()
      // 调用 close() 后，readline 可能还会把当前 chunk 里剩下的行继续发出来，这个守卫要防的就是这种情况
      if (truncated) return;
      if (lines.length === opts.limit) {
        truncated = true;
        rl.close();
        child.kill();
        return;
      }
      lines.push(line);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    /*
    退出码	含义	这里的处理
    0	找到匹配结果	成功
    1	没有找到匹配结果	成功，返回空结果
    2	搜索出现错误，例如部分文件无法读取	如果已经有输出行，允许返回部分结果
    其他	异常情况	抛出错误
    */
    child.on("close", (code) => {
      if (
        truncated ||
        code === 0 ||
        code === 1 ||
        (code === 2 && lines.length > 0)
      )
        resolvePromise({ lines, truncated });
      else reject(new Error(`rg failed (exit ${code}): ${stderr.trim()}`));
    });
  });
}

/** Relative to cwd when inside it, absolute otherwise.
 * 它尽量把项目内路径转换成相对路径
 * 如果路径在项目外，则返回绝对路径
 */
export function displayPath(cwd: string, path: string): string {
  const rel = relative(cwd, resolve(cwd, path));
  return rel.startsWith("..") ? resolve(cwd, path) : rel;
}
