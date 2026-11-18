// Compaction is parked in ./loop-with-compaction.ts. Copy that file over this one to restore it.
import { createOpenAI } from "@ai-sdk/openai";
import { streamText, type ModelMessage, type ToolSet } from "ai";
import "dotenv/config";
import type { ToolRegistry } from "../tools";
import { guardTools, LoopDetector } from "./loop-detection";
import { DEFAULT_RETRY, StreamIdleTimeoutError, withRetry } from "./retry";
import type { TokenBudget } from "./token-budget";

const deepSeek = createOpenAI({
  baseURL: "https://api.deepseek.com",
  apiKey: process.env.DEEPSEEK_API_KEY,
});
const model = deepSeek.chat("deepseek-flash");

// MAX_STEPS = 20 不等于最多 20 次工具调用，而是最多 20 次模型调用
// 如果模型一次生成请求多个工具调用，那么一个 runStep() 也可能执行多个 Tool Call。
const MAX_STEPS = 20;
const STREAM_IDLE_TIMEOUT_MS = 60_000;
/** The first blocked call gives the model a chance to change course; the next one ends the run. */
const MAX_BLOCKED_STEPS = 2;

export type StopReason =
  | "done"
  | "max-steps"
  | "loop-detected"
  | "budget-exceeded";

/** One model call (plus the tool executions it triggers). Throws on API failure. */
async function runStep(messages: ModelMessage[], tools: ToolSet) {
  const controller = new AbortController(); // AbortController 是 JavaScript 内置的 API。它的作用是：主动取消一个正在进行的异步操作。
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Tools have their own timeout; the idle timer only watches the model stream.
  let runningTools = 0;
  const armIdleTimer = () => {
    clearTimeout(timer);
    timer = setTimeout(
      () =>
        controller.abort(new StreamIdleTimeoutError(STREAM_IDLE_TIMEOUT_MS)),
      STREAM_IDLE_TIMEOUT_MS
    );
  };

  const result = streamText({
    model,
    system: `You are a helpful agent. Working directory: ${process.cwd()}`,
    messages,
    tools,
    maxRetries: 0, // retries are handled by withRetry
    onError: () => {}, // errors are rethrown from fullStream; the default handler console.errors them
    abortSignal: controller.signal,
    // Tool 有自己的 timeout，所以再执行 tool 的时，要先清除 idle timer
    onToolExecutionStart: () => {
      runningTools++;
      clearTimeout(timer);
    },
    onToolExecutionEnd: () => {
      // --runningTools 会先减 1，再返回减完后的值。
      // aborted 是一个 boolean：
      // - true：请求已经取消。
      // - false：请求还没有取消。
      // 如果请求没有被取消，则重新启动模型 Stream 的 idle timer。
      if (--runningTools === 0 && !controller.signal.aborted) armIdleTimer();
    },
  });

  // 启动模型 Stream 的 idle timer。如果 AI 一直没有返回任何内容，就可以触发超时。
  armIdleTimer();
  try {
    for await (const part of result.fullStream) {
      switch (part.type) {
        case "text-delta":
          /*
          console.log() 通常会在输出内容后添加换行符。
          而 process.stdout.write() 不会自动换行。
          所以它非常适合实时输出 AI 生成的文字。
          */
          process.stdout.write(part.text);
          break;
        case "tool-call":
          console.log(
            `\n[tool] ${part.toolName} ${JSON.stringify(part.input)}`
          );
          break;
        case "tool-result":
        case "tool-error": {
          const output =
            part.type === "tool-result"
              ? part.output
              : { error: String(part.error) };
          const text =
            typeof output === "string" ? output : JSON.stringify(output);
          console.log(`[${part.type}] ${text.slice(0, 500)}`);
          break;
        }
        case "abort":
          throw (
            controller.signal.reason ?? new Error(`aborted: ${part.reason}`)
            // controller.signal.reason 就是前面的 controller.abort(new StreamIdleTimeoutError(STREAM_IDLE_TIMEOUT_MS))
          );
        case "error":
          throw part.error;
      }
      /* 为什么 switch 后面还有一个 if？
      它的意思是：每处理完一个 Stream 事件，如果当前没有 Tool 正在执行，就重新启动 idle timer。
      举个例子：
      AI 返回 text-delta
              ↓
      runningTools = 0
              ↓
      重新启动 idle timer
              ↓
      AI 又返回 text-delta
              ↓
      重新启动 idle timer

      这样只要 AI 持续产生 Stream 事件，超时计时器就会持续重置。

      如果 AI 停止输出超过规定时间，才会触发 timeout。

      这里和前面 onToolExecutionEnd 中的 armIdleTimer() 有一定的重复性，但它们所处的时机不同：
      - onToolExecutionEnd：Tool 执行完成时，重新启动计时器。
      - if (runningTools === 0)：每处理完一个 Stream 事件时，重新启动计时器。
      两者共同保证：只在没有 Tool 执行时，才监控模型 Stream 的空闲时间。
      */
      if (runningTools === 0) armIdleTimer();
    }

    return {
      responseMessages: await result.responseMessages,
      finishReason: await result.finishReason,
      usage: await result.usage,
    };
  } catch (err) {
    throw controller.signal.aborted ? controller.signal.reason : err;
  } finally {
    clearTimeout(timer);
  }
}

export async function runAgent(
  messages: ModelMessage[],
  budget: TokenBudget,
  registry: ToolRegistry
): Promise<StopReason> {
  const detector = new LoopDetector();
  let blockedSteps = 0;

  // Rebuilt per attempt: tools loaded by tool_search join from the next step.
  const callModel = () =>
    withRetry(() => runStep(messages, guardTools(registry.toolSet(), detector)), {
      ...DEFAULT_RETRY,
      onRetry: ({ attempt, delayMs, error }) => {
        const reason = error instanceof Error ? error.message : String(error);
        console.log(
          `\n[retry ${attempt}/${
            DEFAULT_RETRY.maxRetries
          }] ${reason} — retrying in ${(delayMs / 1000).toFixed(1)}s`
        );
      },
    });

  for (let step = 0; step < MAX_STEPS; step++) {
    if (budget.status() === "exceeded" || !budget.canAffordNextStep()) {
      console.log(`\n[budget] token budget exhausted: ${budget.summary()}`);
      return "budget-exceeded";
    }

    const notices = registry.drainNotices();
    if (notices.length > 0) {
      for (const n of notices) console.log(`\n[job] ${n}`);
      remind(messages, notices);
    }

    const result = await callModel();

    budget.record(result.usage);
    messages.push(...result.responseMessages);
    if (budget.shouldWarn())
      console.log(`\n[budget] warning: ${budget.summary()}`);

    const alerts = detector.drain();
    const blocked = alerts.find((a) => a.level === "critical");
    if (blocked) {
      if (++blockedSteps >= MAX_BLOCKED_STEPS) {
        console.log(`\n[loop] stopped (${blocked.kind}): ${blocked.message}`);
        return "loop-detected";
      }
      console.log(
        `\n[loop] blocked a tool call (${blocked.kind}): ${blocked.message}`
      );
    }

    if (result.finishReason !== "tool-calls") return "done";

    const warnings = alerts.filter((a) => a.level === "warn");
    if (warnings.length > 0) {
      console.log(
        `\n[loop] warning (${warnings
          .map((w) => w.kind)
          .join(", ")}), nudging the model`
      );
      remind(messages, warnings.map((w) => w.message));
    }
  }

  console.log(`\n[stopped after ${MAX_STEPS} steps]`);
  return "max-steps";
}

/**
 * Appends reminders to the trailing user message, or adds one. A trailing user
 * message hasn't been sent yet, so changing it doesn't break the prompt cache.
 */
function remind(messages: ModelMessage[], texts: string[]) {
  const reminder = texts
    .map((t) => `<system-reminder>${t}</system-reminder>`)
    .join("\n");
  const last = messages.at(-1);
  if (last?.role === "user" && typeof last.content === "string")
    last.content += `\n\n${reminder}`;
  else messages.push({ role: "user", content: reminder });
}
