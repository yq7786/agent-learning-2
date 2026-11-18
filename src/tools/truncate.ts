import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const DEFAULT_MAX_RESULT_CHARS = 30_000;

const SPILL_DIR = join(tmpdir(), "superagent", "tool-results");

/**
 * Keeps the head and the tail (the end of a log is usually where the error
 * is) and cuts at line boundaries when one is close enough.
 */
export function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;

  let head = text.slice(0, Math.floor(maxChars / 2));
  let tail = text.slice(text.length - Math.ceil(maxChars / 2));
  // Prefer whole lines, but don't give up more than half of either side for them.
  const headCut = head.lastIndexOf("\n");
  if (headCut >= head.length / 2) head = head.slice(0, headCut + 1);
  const tailCut = tail.indexOf("\n");
  if (tailCut !== -1 && tailCut <= tail.length / 2)
    tail = tail.slice(tailCut + 1);

  const omitted = text.slice(head.length, text.length - tail.length);
  const lines = omitted.split("\n").length - 1;
  const marker = `... [${omitted.length} chars, ${lines} lines omitted] ...`;
  return `${head.endsWith("\n") ? head : `${head}\n`}${marker}\n${tail}`;
}

/**
 * Over the limit, the full text goes to a file and the model gets a head/tail
 * preview plus the path, so nothing is lost: it can read_file or grep the rest.
 */
export async function limitOutput(
  text: string,
  opts: { maxChars: number; toolName: string; toolCallId: string }
): Promise<string> {
  if (text.length <= opts.maxChars) return text;
  const preview = truncateMiddle(text, opts.maxChars);
  const size = `Output was ${text.length} chars, over the ${opts.maxChars} limit`;
  try {
    const path = await spillToFile(text, opts.toolName, opts.toolCallId);
    return `${preview}\n\n[${size}. Full output saved to ${path}; use read_file with offset/limit, or grep, to see the omitted part.]`;
  } catch {
    return `${preview}\n\n[${size}; the middle was omitted.]`;
  }
}

async function spillToFile(
  text: string,
  toolName: string,
  toolCallId: string
): Promise<string> {
  await mkdir(SPILL_DIR, { recursive: true });
  const id = `${toolName}-${toolCallId}`.replace(/[^\w.-]/g, "_");
  const path = join(SPILL_DIR, `${id}.txt`);
  await writeFile(path, text, "utf8");
  return path;
}
