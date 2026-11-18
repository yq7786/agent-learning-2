import { APICallError, NoOutputGeneratedError } from "ai";

export interface RetryOptions {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** Give up instead of waiting when the server asks for a longer pause. */
  maxRetryAfterMs: number;
  onRetry?: (info: {
    attempt: number;
    delayMs: number;
    error: unknown;
  }) => void;
}

export const DEFAULT_RETRY: RetryOptions = {
  maxRetries: 5,
  baseDelayMs: 1_000,
  maxDelayMs: 32_000,
  maxRetryAfterMs: 60_000,
};

/** Thrown when the model stream produces no chunk for too long. */
export class StreamIdleTimeoutError extends Error {
  constructor(ms: number) {
    super(`stream idle for ${ms}ms`);
    this.name = "StreamIdleTimeoutError";
  }
}

const RETRYABLE_STATUS = new Set([408, 409, 429, 500, 502, 503, 504, 529]);

const NETWORK_ERROR_CODES = new Set([
  // Bun
  "ConnectionRefused",
  "ConnectionClosed",
  "FailedToOpenSocket",
  // Node / undici
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

// A 429 caused by an exhausted quota/balance won't clear up by waiting.
const NON_RETRYABLE_BODY = /insufficient_quota|insufficient balance|billing/i;

/** Walks `error` and its `cause` chain, guarding against cycles. */
export function* causeChain(error: unknown): Generator<any> {
  const seen = new Set<unknown>();
  for (let e: any = error; e != null && !seen.has(e); e = e.cause) {
    seen.add(e);
    yield e;
  }
}

export function isRetryableError(error: unknown): boolean {
  for (const e of causeChain(error)) {
    // 如果是本文件定义的流空闲超时错误，认为可以重试。
    if (e instanceof StreamIdleTimeoutError) return true;
    if (e?.name === "TimeoutError") return true;
    // Stream ended without producing anything — usually a transient provider hiccup.
    // NoOutputGeneratedError 来自 ai 包。代码把“流结束但没有产生输出”视为可能是服务提供方的暂时性问题，因此允许重试。
    if (NoOutputGeneratedError.isInstance(e)) return true;
    // API 调用错误，来自 ai 包
    if (APICallError.isInstance(e)) {
      // A 429 caused by an exhausted quota/balance 额度耗尽、余额不足、账单问题 won't clear up by waiting.
      if (e.responseBody && NON_RETRYABLE_BODY.test(e.responseBody))
        return false;
      if (e.statusCode !== undefined) return RETRYABLE_STATUS.has(e.statusCode);
      return e.isRetryable;
    }
    if (typeof e.code === "string" && NETWORK_ERROR_CODES.has(e.code))
      return true;
    if (
      e instanceof TypeError &&
      /fetch failed|network|terminated/i.test(e.message)
    ) {
      return true;
    }
  }
  return false;
}

/** Server-requested delay from `retry-after-ms` / `retry-after` headers. */
export function getRetryAfterMs(error: unknown): number | undefined {
  for (const e of causeChain(error)) {
    if (APICallError.isInstance(e) && e.responseHeaders) {
      const h = e.responseHeaders;
      const ms = parseFloat(h["retry-after-ms"] ?? "");
      if (Number.isFinite(ms)) return ms;
      const after = h["retry-after"];
      if (after) {
        const seconds = parseFloat(after);
        if (Number.isFinite(seconds)) return seconds * 1000;
        const date = Date.parse(after);
        if (Number.isFinite(date)) return Math.max(0, date - Date.now());
      }
    }
  }
  return undefined;
}

/**
 * Server `retry-after` wins; otherwise exponential backoff with ±25% jitter,
 * capped at `maxDelayMs`. Returns undefined when the server asks us to wait
 * longer than `maxRetryAfterMs` (retrying sooner would just fail again).
 */
export function computeDelayMs(
  attempt: number,
  opts: RetryOptions,
  error: unknown
): number | undefined {
  const retryAfter = getRetryAfterMs(error);
  if (retryAfter !== undefined) {
    return retryAfter <= opts.maxRetryAfterMs ? retryAfter : undefined;
  }
  const exp = Math.min(opts.baseDelayMs * 2 ** (attempt - 1), opts.maxDelayMs);
  return Math.round(exp * (0.75 + Math.random() * 0.5));
}

export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  opts: RetryOptions = DEFAULT_RETRY
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (error) {
      if (attempt >= opts.maxRetries || !isRetryableError(error)) throw error;
      const delayMs = computeDelayMs(attempt + 1, opts, error);
      if (delayMs === undefined) throw error;
      opts.onRetry?.({ attempt: attempt + 1, delayMs, error });
      // 原代码中的 r 只是参数名，也可以叫 resolve；后者通常更容易读懂。
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}
