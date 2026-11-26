import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir, platform, release } from "node:os";
import { join } from "node:path";
import { truncateMiddle } from "../tools/truncate";
import { PromptPipe, type PromptSection } from "./pipe";

const MAX_INSTRUCTIONS_CHARS = 20_000;

export const identity: PromptSection = {
  name: "identity",
  kind: "static",
  render: () =>
    `You are SuperAgent, a coding agent that works in the user's project through tools.

- Read files before changing them; don't edit from memory.
- Do what was asked; don't add features or refactors nobody requested.
- When a tool call fails, read the error and change your approach instead of repeating the same call.
- Keep answers short and direct. Reference code as path:line.`,
};

export const toolGuidance: PromptSection = {
  name: "tools",
  kind: "static",
  render: ({ registry }) => {
    const lines = [
      "# Tools and context",
      "- Make independent tool calls in parallel in one step.",
      "- Long tool output is cut down and the full text saved to a file; the result says where. Use read_file with offset/limit or grep on that file instead of re-running the command.",
      "- To save context, old tool results may later be replaced by a note saying how to get them back, and older conversation may be replaced by a summary. Write down findings you'll need later in your replies, and use update_plan for multi-step work, so they survive.",
    ];
    // deferred tool 的名字已经在 tool_search 上；searchHint 只是给用来检索打分
    if (registry.deferredTools().length > 0)
      lines.push(
        "- Some tools aren't loaded yet. If you need a capability you don't see, look for it with tool_search."
      );
    return lines.join("\n");
  },
};

/** AGENTS.md / CLAUDE.md, user-wide first, then the project's. */
export const projectInstructions: PromptSection = {
  name: "instructions",
  kind: "static",
  render: ({ cwd }) => {
    const files = [
      join(homedir(), ".superagent", "AGENTS.md"),
      join(cwd, "AGENTS.md"),
      join(cwd, "CLAUDE.md"),
    ];
    const found = files.flatMap((path) => {
      if (!existsSync(path)) return [];
      const text = readFileSync(path, "utf8").trim();
      return text
        ? [
            `<instructions path="${path}">\n${truncateMiddle(
              text,
              MAX_INSTRUCTIONS_CHARS
            )}\n</instructions>`,
          ]
        : [];
    });
    if (found.length === 0) return null;
    return `# Instructions\nFollow these instructions from the user and the project. Later files take precedence.\n\n${found.join(
      "\n\n"
    )}`;
  },
};

/** Day precision only: anything finer would change the prompt between sessions and every second. */
const day = (d: Date) => d.toISOString().slice(0, 10);

//日期：会话打开时写一次， 动态日期：跨日才有在 createPromptPipe 中加载
export const environment: PromptSection = {
  name: "environment",
  kind: "static",
  render: ({ cwd, now }) => {
    const lines = [
      "# Environment",
      `Working directory: ${cwd}`,
      `Platform: ${platform()} ${release()}`,
      `Shell: ${process.env.SHELL ?? "unknown"}`,
      `Today's date: ${day(now)}`,
    ];
    const git = gitSnapshot(cwd);
    if (git) lines.push("", git);
    return lines.join("\n");
  },
};

/** The environment section has the start date; this reports when it changes. */
export function dateChange(start: Date): PromptSection {
  return {
    name: "date",
    kind: "dynamic",
    render: ({ now }) =>
      day(now) === day(start)
        ? null
        : `The date has changed. Today's date is now ${day(now)}.`,
  };
}

function gitSnapshot(cwd: string): string | null {
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 3_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  try {
    const branch = git("rev-parse", "--abbrev-ref", "HEAD");
    const status = git("status", "--short").split("\n").filter(Boolean);
    const shown = status.slice(0, 20);
    if (status.length > shown.length)
      shown.push(`… and ${status.length - shown.length} more`);
    const log = git("log", "--oneline", "-5");
    return [
      "Git status at session start (a snapshot; it does not update):",
      `Branch: ${branch}`,
      `Changes:\n${shown.join("\n") || "(clean)"}`,
      `Recent commits:\n${log || "(none)"}`,
    ].join("\n");
  } catch {
    return null;
  }
}

export function createPromptPipe(start = new Date()): PromptPipe {
  return new PromptPipe().use(
    identity,
    toolGuidance,
    projectInstructions,
    environment,
    dateChange(start)
  );
}
