import type { RWLock } from "./rw-lock";
import type { ToolSession } from "./session";
import { DEFAULT_MAX_RESULT_CHARS, limitOutput } from "./truncate";
import type { ToolDefinition } from "./types";

export const DEFAULT_TIMEOUT_MS = 60_000;

/** Per-session state shared by every tool call. */
export interface ExecutionEnv {
  cwd: string;
  lock: RWLock;
  session: ToolSession;
}

export class ToolTimeoutError extends Error {
  constructor(toolName: string, ms: number) {
    super(`${toolName} timed out after ${ms}ms`);
    this.name = "ToolTimeoutError";
  }
}

/**
 * One tool call: lock → execute (with timeout) → limit output → unlock.
 *
 * Concurrency-safe calls take the lock shared and run in parallel; anything
 * else takes it exclusive and runs alone, after every earlier call and before
 * every later one.
 */
export async function runTool(
  tool: ToolDefinition,
  input: unknown,
  call: { toolCallId: string; abortSignal?: AbortSignal },
  env: ExecutionEnv
): Promise<string> {
  const safe =
    typeof tool.isConcurrencySafe === "function"
      ? tool.isConcurrencySafe(input)
      : tool.isConcurrencySafe === true;
  // 如果 acquire 被挂着，就停在这行
  const release = await env.lock.acquire(
    safe ? "shared" : "exclusive",
    call.abortSignal
  );

  // The timeout starts once the lock is held; time spent queueing doesn't count.
  // 工具超时时间从成功获得锁之后才开始计算，排队等待锁的时间不计入工具自身的超时
  const timeoutMs = tool.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timeout = new AbortController();
  // 如果工具执行超过设定时间，就触发 abort 信号，中断工具执行。
  const timer = setTimeout(
    () => timeout.abort(new ToolTimeoutError(tool.name, timeoutMs)),
    timeoutMs
  );
  // call.abortSignal 来自于 agent 调用 streamText 里传进去的 controller.signal
  // 所以 call.abortSignal 是 Agent/AI SDK 调用的取消信号
  // AbortSignal.any() 的作用是：只要其中任何一个信号触发取消，组合后的 signal 就会取消。
  const signal = call.abortSignal
    ? AbortSignal.any([call.abortSignal, timeout.signal])
    : timeout.signal;
  try {
    const output = await abortable(
      tool.execute(input, {
        toolCallId: call.toolCallId,
        signal,
        cwd: env.cwd,
        session: env.session,
      }),
      signal
    );
    return await limitOutput(output, {
      maxChars: tool.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS,
      toolName: tool.name,
      toolCallId: call.toolCallId,
    });
  } finally {
    clearTimeout(timer);
    release();
  }
}

/** abortable() 会同时关注工具 Promise 和取消信号
 * 工具先完成，就返回执行结果。 取消信号先触发，就让外层 Promise 以错误结束。
 * 这里有一个值得特别理解的细节：abortable() 并不能保证底层的真实操作已经被停止。它保证的是外层等待可以结束。
 * 传进去两样东西：
    - promise：工具的执行结果。比如跑一条 shell 命令，跑完才有结果。
    - signal：取消开关。超时，或者用户中途取消，这个开关就会被拨到“已取消”。
  没有 abortable 的话，await tool.execute(...) 会一直等到工具自己结束。
  工具卡住时，锁也一直被占着，后面的工具都进不来。
  abortable 让等待可以提前结束，finally 里就能放锁。
 * Settles as soon as `signal` aborts, even if the tool ignores it, so a hung
 * tool can't hold the lock forever. The tool itself may keep running.
 */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  // a rejection that lands after we stopped waiting
  // 先给原来那个任务先挂一个“出错了也别吵”的处理，防止后面报错。
  // 想象你已经不等快递了，但快递后来发现地址写错，按了门铃。
  // 没人应门时，程序会报 Unhandled Promise Rejection（没人处理的失败）。
  // 这行就是提前说：后来如果工具执行失败，我知道了，不用报警。
  promise.catch(() => {});
  // 包一层新的等待。外面的 await 等的是这一层，不是工具本身。
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) return onAbort();
    // 表示这个监听最多触发一次，触发后会摘掉它。
    signal.addEventListener("abort", onAbort, { once: true });
    promise
      .then(resolve, reject) // 工具先做完：成功就 resolve（把结果交出去），失败就 reject（把错误交出去）
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}
