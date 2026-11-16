import { APICallError, type ModelMessage, type ToolResultPart } from "ai";
import { causeChain } from "./retry";

const OVERFLOW_PATTERN =
  /context[_ ]length|maximum context|context window|prompt is too long|too many tokens|reduce the length/i;

export function isContextOverflowError(error: unknown): boolean {
  for (const e of causeChain(error)) {
    if (!APICallError.isInstance(e)) continue;
    if (e.statusCode === 413) return true;
    if (OVERFLOW_PATTERN.test(`${e.message} ${e.responseBody ?? ""}`)) return true;
  }
  return false;
}

/** The model is usually still working with its latest results, so these are never cleared. */
const KEEP_RECENT_TOOL_RESULTS = 4;

const CLEARED_OUTPUT: ToolResultPart["output"] = {
  type: "text",
  value: "[Old tool output cleared to save context. Re-run the tool if you still need it.]",
};

const DROPPED_NOTICE =
  "<system-reminder>Earlier conversation was removed to fit the context window.</system-reminder>";

export interface CompactionResult {
  clearedToolResults: number;
  /** Net number of messages removed from the front; indexes after it shift down by this much. */
  droppedMessages: number;
}

const size = (value: unknown) => JSON.stringify(value).length;

/**
 * Shrinks `messages` in place to roughly `keepRatio` of its current size:
 * first clears old tool outputs, then drops whole turns from the front.
 * Messages from `keepFrom` on (the turn in progress) are never dropped.
 */
export function compactMessages(
  messages: ModelMessage[],
  keepRatio: number,
  keepFrom: number,
): CompactionResult {
  const result: CompactionResult = { clearedToolResults: 0, droppedMessages: 0 };
  let total = messages.reduce((n, m) => n + size(m), 0);
  const target = total * keepRatio;

  const toolResults: ToolResultPart[] = [];
  for (const m of messages) {
    if (m.role !== "tool") continue;
    for (const part of m.content) if (part.type === "tool-result") toolResults.push(part);
  }
  const clearedSize = size(CLEARED_OUTPUT);
  for (const part of toolResults.slice(0, -KEEP_RECENT_TOOL_RESULTS)) {
    if (total <= target) return result;
    const saved = size(part.output) - clearedSize;
    if (saved <= 0) continue;
    part.output = CLEARED_OUTPUT;
    total -= saved;
    result.clearedToolResults++;
  }
  if (total <= target) return result;

  // Only cut right before a user message so no tool call is separated from its result.
  let cut = 0;
  let dropped = 0;
  for (let i = 1; i <= keepFrom && i < messages.length; i++) {
    dropped += size(messages[i - 1]);
    if (messages[i]!.role !== "user") continue;
    cut = i;
    if (total - dropped <= target) break;
  }
  if (cut > 0) {
    messages.splice(0, cut, { role: "user", content: DROPPED_NOTICE });
    result.droppedMessages = cut - 1;
  }
  return result;
}
