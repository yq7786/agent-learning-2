import type { ModelMessage } from "ai";
import type { AgentSession } from "../agent/session";
import { CLEARED_PREFIX } from "../context/prune";
import {
  estimateMessageTokens,
  estimateTextTokens,
  estimateToolTokens,
  toolOutputText,
} from "../context/tokens";
import { summaryMessage } from "../session/conversation";

const BAR_CELLS = 50;
const color = (code: number, s: string) => `\x1b[38;5;${code}m${s}\x1b[0m`;
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const fmt = (tokens: number) => (tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens));

interface Slice {
  name: string;
  tokens: number;
  color: number;
  detail?: string;
}

/** Like Claude Code's /context: which categories fill the window, plus the thresholds that act on it. */
export function renderContext(session: AgentSession): string {
  const { conversation, context, prompt, registry } = session;
  const window = context.options.contextWindow;
  const tools = registry.toolSet();
  const sections = prompt.inspect(session.promptContext());

  const messages = splitMessages(conversation.entries.map((e) => e.message));
  const slices: Slice[] = [
    {
      name: "System prompt",
      tokens: sections
        .filter((s) => s.kind === "static")
        .reduce((n, s) => n + (s.text ? estimateTextTokens(s.text) : 0), 0),
      color: 135,
      detail: sections
        .filter((s) => s.kind === "static" && s.text)
        .map((s) => `${s.name} ${fmt(estimateTextTokens(s.text!))}`)
        .join(", "),
    },
    {
      name: "Tool schemas",
      tokens: estimateToolTokens(tools),
      color: 141,
      detail: `${Object.keys(tools).length} tools`,
    },
    {
      name: "Summary",
      tokens: conversation.compaction
        ? estimateMessageTokens(summaryMessage(conversation.compaction.summary))
        : 0,
      color: 179,
    },
    { name: "User messages", tokens: messages.user, color: 75 },
    { name: "Assistant + tool calls", tokens: messages.assistant, color: 114 },
    {
      name: "Tool results",
      tokens: messages.results,
      color: 209,
      detail: messages.cleared > 0 ? `${messages.cleared} cleared` : undefined,
    },
  ];

  const estimate = context.estimate();
  const used = slices.reduce((n, s) => n + s.tokens, 0);
  let bar = "";
  for (const s of slices) bar += color(s.color, "█".repeat(Math.round((s.tokens / window) * BAR_CELLS)));
  const usedCells = Math.min(BAR_CELLS, Math.round((used / window) * BAR_CELLS));
  bar += dim("░".repeat(BAR_CELLS - usedCells));

  const pct = (n: number) => `${((n / window) * 100).toFixed(1)}%`;
  const lines = [
    "",
    `Context  ~${fmt(estimate)} / ${fmt(window)} tokens (${pct(estimate)})  ${dim(`session ${conversation.id ?? "unsaved"}`)}`,
    bar,
    "",
  ];
  for (const s of slices) {
    if (s.tokens === 0) continue;
    const detail = s.detail ? dim(`  ${s.detail}`) : "";
    lines.push(`${color(s.color, "■")} ${s.name.padEnd(24)}${fmt(s.tokens).padStart(7)}  ${pct(s.tokens).padStart(6)}${detail}`);
  }
  lines.push(`${dim("░")} ${"Free".padEnd(24)}${fmt(Math.max(0, window - estimate)).padStart(7)}`);

  const opts = context.options;
  lines.push(
    "",
    dim(`Auto-compact at ${fmt(context.tokensAt(opts.compactAt))} (${opts.compactAt * 100}%), microcompact first`),
    dim("Category sizes are estimates; the total uses the last API-reported size when there is one.")
  );
  return lines.join("\n");
}

function splitMessages(messages: ModelMessage[]) {
  const out = { user: 0, assistant: 0, results: 0, cleared: 0 };
  for (const m of messages) {
    const tokens = estimateMessageTokens(m);
    if (m.role === "user" || m.role === "system") out.user += tokens;
    else if (m.role === "assistant") out.assistant += tokens;
    else {
      out.results += tokens;
      for (const p of m.content)
        if (p.type === "tool-result" && toolOutputText(p.output).startsWith(CLEARED_PREFIX))
          out.cleared++;
    }
  }
  return out;
}
