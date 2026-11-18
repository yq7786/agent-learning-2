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
  // No await before this line: queue position must follow call order.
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

/**
 * Settles as soon as `signal` aborts, even if the tool ignores it, so a hung
 * tool can't hold the lock forever. The tool itself may keep running.
 */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  promise.catch(() => {}); // a rejection that lands after we stopped waiting
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}
