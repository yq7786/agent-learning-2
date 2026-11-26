import type { ModelMessage } from "ai";
import { randomUUID } from "node:crypto";
import type { Entry } from "../../src/session/conversation";

export const user = (text: string): ModelMessage => ({ role: "user", content: text });

export const say = (text: string): ModelMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
});

export const call = (id: string, toolName: string, input: unknown): ModelMessage => ({
  role: "assistant",
  content: [{ type: "tool-call", toolCallId: id, toolName, input }],
});

export const result = (
  id: string,
  toolName: string,
  value: string,
  type: "text" | "error-text" = "text"
): ModelMessage => ({
  role: "tool",
  content: [{ type: "tool-result", toolCallId: id, toolName, output: { type, value } }],
});

export const entry = (message: ModelMessage): Entry => ({
  id: randomUUID(),
  at: Date.now(),
  message,
});

/** The text of the first tool result in `message`. */
export function outputOf(message: ModelMessage): string {
  if (message.role !== "tool") throw new Error("not a tool message");
  const part = message.content[0];
  if (part?.type !== "tool-result" || !("value" in part.output)) throw new Error("no result");
  return String(part.output.value);
}

/** A read_file call and its result, `chars` long. */
export function readStep(n: number, chars: number): Entry[] {
  return [
    entry(call(`c${n}`, "read_file", { path: `src/file${n}.ts` })),
    entry(result(`c${n}`, "read_file", "x".repeat(chars))),
  ];
}
