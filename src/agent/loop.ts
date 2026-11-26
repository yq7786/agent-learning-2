import {
  streamText,
  type LanguageModelUsage,
  type ModelMessage,
  type ToolSet,
} from "ai";
import { isContextOverflowError } from "../context/compaction";
import { guardTools, LoopDetector } from "./loop-detection";
import { model } from "./model";
import { DEFAULT_RETRY, StreamIdleTimeoutError, withRetry } from "./retry";
import type { AgentSession } from "./session";

// MAX_STEPS = 20 不等于最多 20 次工具调用，而是最多 20 次模型调用
// 如果模型一次生成请求多个工具调用，那么一个 runStep() 也可能执行多个 Tool Call。
const MAX_STEPS = 20;
const STREAM_IDLE_TIMEOUT_MS = 60_000;
/** The first blocked call gives the model a chance to change course; the next one ends the run. */
const MAX_BLOCKED_STEPS = 2;

export type StopReason =
  | "done"
  | "max-steps"
  | "loop-detected";

/** One model call (plus the tool executions it triggers). Throws on API failure. */
async function runStep(system: string, messages: ModelMessage[], tools: ToolSet) {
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
    system,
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

export async function runAgent(session: AgentSession): Promise<StopReason> {
  const { conversation, context, registry, usage, prompt } = session;
  const detector = new LoopDetector();
  let blockedSteps = 0;
  // Built once per session and never edited, so it stays a prompt-cache hit.
  const system = prompt.system(session.promptContext());

  const callModel = (tools: ToolSet) =>
    withRetry(
      () => runStep(system, conversation.messages(), guardTools(tools, detector)),
      {
        ...DEFAULT_RETRY,
        onRetry: ({ attempt, delayMs, error }) => {
          const reason = error instanceof Error ? error.message : String(error);
          console.log(
            `\n[retry ${attempt}/${
              DEFAULT_RETRY.maxRetries
            }] ${reason} — retrying in ${(delayMs / 1000).toFixed(1)}s`
          );
        },
      }
    );

  // Our estimate was too low or the window is smaller than configured: compact
  // harder and try once more.
  const callWithOverflowRecovery = async (tools: ToolSet) => {
    try {
      return await callModel(tools);
    } catch (err) {
      if (!isContextOverflowError(err)) throw err;
      console.log("\n[context] the prompt was too long for the model; compacting and retrying");
      if (!(await context.compact("overflow"))) throw err;
      conversation.flush();
      return callModel(tools);
    }
  };

  for (let step = 0; step < MAX_STEPS; step++) {
    // Rebuilt every step: tools loaded by tool_search join from the next step.
    const tools = registry.toolSet();
    context.baseTokens = session.baseTokens(tools);

    const notices = registry.drainNotices();
    for (const n of notices) console.log(`\n[job] ${n}`);
    conversation.remind([...prompt.reminders(session.promptContext()), ...notices]);

    await context.beforeStep();

    // Saved before the call, so a crash mid-step still leaves the user's message on disk.
    conversation.flush();
    const result = await callWithOverflowRecovery(tools);

    usage.record(result.usage);
    await context.limitStepResults(result.responseMessages);
    conversation.append(...result.responseMessages);
    conversation.recordUsage(contextTokens(result.usage));
    conversation.flush();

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
      conversation.remind(warnings.map((w) => w.message));
    }
  }

  console.log(`\n[stopped after ${MAX_STEPS} steps]`);
  return "max-steps";
}

/** The prompt just sent plus the reply: the size of everything up to the reply. */
function contextTokens(usage: LanguageModelUsage): number | undefined {
  if (usage.inputTokens === undefined) return undefined;
  return usage.inputTokens + (usage.outputTokens ?? 0);
}
