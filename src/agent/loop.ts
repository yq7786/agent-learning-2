import { createOpenAI } from "@ai-sdk/openai";
import { streamText, tool, type ModelMessage } from "ai";
import "dotenv/config";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { compactMessages, isContextOverflowError } from "./compaction";
import { LoopDetector } from "./loop-detection";
import { DEFAULT_RETRY, StreamIdleTimeoutError, withRetry } from "./retry";
import type { TokenBudget } from "./token-budget";

const deepSeek = createOpenAI({
  baseURL: "https://api.deepseek.com",
  apiKey: process.env.DEEPSEEK_API_KEY,
});
const model = deepSeek.chat("deepseek-flash");

const MAX_STEPS = 20;
const STREAM_IDLE_TIMEOUT_MS = 60_000;
const MAX_TOOL_OUTPUT_CHARS = 20_000;

const CONTEXT_WINDOW = Number(process.env.CONTEXT_WINDOW ?? 128_000);
/** Compact once a request fills this share of the window, down to COMPACT_TO. */
const COMPACT_AT = 0.8;
const COMPACT_TO = 0.5;
const MAX_OVERFLOW_COMPACTIONS = 2;

/** Keeps head and tail: the end of a log is usually where the error is. */
function truncate(text: string | undefined, max = MAX_TOOL_OUTPUT_CHARS) {
  if (!text || text.length <= max) return text;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n\n... [${
    text.length - max
  } characters truncated] ...\n\n${text.slice(-half)}`;
}

const tools = {
  bash: tool({
    description:
      "Run a shell command in the current working directory and return stdout/stderr.",
    inputSchema: z.object({
      command: z.string().describe("The shell command to run"),
    }),
    execute: async ({ command }) => {
      try {
        const { stdout, stderr } = await promisify(exec)(command, {
          timeout: 30_000,
          maxBuffer: 1024 * 1024,
        });
        return { stdout: truncate(stdout), stderr: truncate(stderr) };
      } catch (err: any) {
        return {
          error: truncate(err.message),
          stdout: truncate(err.stdout),
          stderr: truncate(err.stderr),
        };
      }
    },
  }),
};

export type StopReason =
  | "done"
  | "max-steps"
  | "loop-detected"
  | "budget-exceeded";

interface ToolOutcome {
  name: string;
  input: unknown;
  output: unknown;
}

/** One model call (plus the tool executions it triggers). Throws on API failure. */
async function runStep(messages: ModelMessage[]) {
  const controller = new AbortController();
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
    onToolExecutionStart: () => {
      runningTools++;
      clearTimeout(timer);
    },
    onToolExecutionEnd: () => {
      if (--runningTools === 0 && !controller.signal.aborted) armIdleTimer();
    },
  });

  const pending = new Map<string, { name: string; input: unknown }>();
  const outcomes: ToolOutcome[] = [];

  armIdleTimer();
  try {
    for await (const part of result.fullStream) {
      switch (part.type) {
        case "text-delta":
          process.stdout.write(part.text);
          break;
        case "tool-call":
          pending.set(part.toolCallId, {
            name: part.toolName,
            input: part.input,
          });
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
          const call = pending.get(part.toolCallId);
          pending.delete(part.toolCallId);
          if (call) outcomes.push({ ...call, output });
          console.log(`[${part.type}] ${JSON.stringify(output).slice(0, 500)}`);
          break;
        }
        case "abort":
          throw (
            controller.signal.reason ?? new Error(`aborted: ${part.reason}`)
          );
        case "error":
          throw part.error;
      }
      if (runningTools === 0) armIdleTimer();
    }

    return {
      responseMessages: await result.responseMessages,
      finishReason: await result.finishReason,
      usage: await result.usage,
      outcomes,
    };
  } catch (err) {
    throw controller.signal.aborted ? controller.signal.reason : err;
  } finally {
    clearTimeout(timer);
  }
}

export async function runAgent(
  messages: ModelMessage[],
  budget: TokenBudget
): Promise<StopReason> {
  const detector = new LoopDetector();
  let turnStart = messages.findLastIndex((m) => m.role === "user");

  const compact = (keepRatio: number, reason: string) => {
    const { clearedToolResults, droppedMessages } = compactMessages(
      messages,
      keepRatio,
      turnStart
    );
    turnStart -= droppedMessages;
    const changed = clearedToolResults + droppedMessages > 0;
    if (changed) {
      console.log(
        `\n[context] ${reason}: cleared ${clearedToolResults} old tool outputs, dropped ${droppedMessages} earlier messages`
      );
    }
    return changed;
  };

  const callModel = async () => {
    for (let compactions = 0; ; compactions++) {
      try {
        return await withRetry(() => runStep(messages), {
          ...DEFAULT_RETRY,
          onRetry: ({ attempt, delayMs, error }) => {
            const reason =
              error instanceof Error ? error.message : String(error);
            console.log(
              `\n[retry ${attempt}/${
                DEFAULT_RETRY.maxRetries
              }] ${reason} — retrying in ${(delayMs / 1000).toFixed(1)}s`
            );
          },
        });
      } catch (err) {
        if (
          compactions >= MAX_OVERFLOW_COMPACTIONS ||
          !isContextOverflowError(err)
        )
          throw err;
        if (!compact(0.5, "context window exceeded")) throw err;
      }
    }
  };

  for (let step = 0; step < MAX_STEPS; step++) {
    if (budget.status() === "exceeded" || !budget.canAffordNextStep()) {
      console.log(`\n[budget] token budget exhausted: ${budget.summary()}`);
      return "budget-exceeded";
    }

    if (budget.lastInputTokens >= CONTEXT_WINDOW * COMPACT_AT) {
      compact(
        (CONTEXT_WINDOW * COMPACT_TO) / budget.lastInputTokens,
        "near context limit"
      );
    }

    const result = await callModel();

    budget.record(result.usage);
    messages.push(...result.responseMessages);
    if (budget.shouldWarn())
      console.log(`\n[budget] warning: ${budget.summary()}`);

    for (const o of result.outcomes) detector.record(o.name, o.input, o.output);
    const verdict = detector.check();
    if (verdict.level === "critical") {
      console.log(`\n[loop] stopped (${verdict.kind}): ${verdict.message}`);
      return "loop-detected";
    }

    if (result.finishReason !== "tool-calls") return "done";

    if (verdict.level === "warn") {
      console.log(`\n[loop] warning (${verdict.kind}), nudging the model`);
      messages.push({
        role: "user",
        content: `<system-reminder>${verdict.message}</system-reminder>`,
      });
    }
  }

  console.log(`\n[stopped after ${MAX_STEPS} steps]`);
  return "max-steps";
}
