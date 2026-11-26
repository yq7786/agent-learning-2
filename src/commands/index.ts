import type { AgentSession } from "../agent/session";
import { Conversation } from "../session/conversation";
import { SessionStore } from "../session/store";
import { renderContext } from "./context-view";

export interface Command {
  name: string;
  args?: string;
  description: string;
  run(args: string, session: AgentSession): void | Promise<void>;
}

const help: Command = {
  name: "help",
  description: "List commands",
  run: () => {
    for (const c of commands)
      console.log(
        `  /${c.name}${c.args ? ` ${c.args}` : ""}`.padEnd(34) + c.description
      );
  },
};

const compact: Command = {
  name: "compact",
  args: "[focus instructions]",
  description: "Summarize the conversation so far to free context",
  run: async (args, { context }) => {
    const report = await context.compact("manual", args || undefined);
    if (!report) console.log("Nothing to compact yet.");
  },
};

const context: Command = {
  name: "context",
  description: "Show what is using the context window",
  run: (_, session) => console.log(renderContext(session)),
};

const sessions: Command = {
  name: "sessions",
  description: "List saved sessions for this project",
  run: (_, { registry, conversation }) => {
    const list = SessionStore.list(registry.cwd).slice(0, 15);
    if (list.length === 0) return console.log("No saved sessions yet.");
    for (const s of list) {
      const mark = s.id === conversation.id ? "*" : " ";
      const when = s.updatedAt.toLocaleString("sv-SE").slice(0, 16);
      console.log(
        `${mark} ${s.id.slice(0, 8)}  ${when}  ${String(
          s.messageCount
        ).padStart(4)} msgs  ${s.title}`
      );
    }
    console.log("\nResume one with /resume <id> (a unique prefix is enough).");
  },
};

const resume: Command = {
  name: "resume",
  args: "<session id>",
  description: "Switch to a saved session",
  run: async (args, session) => {
    if (!args) return sessions.run("", session);
    const store = SessionStore.open(session.registry.cwd, args.trim());
    if (store.id === session.conversation.id)
      return console.log("Already in that session.");
    const conversation = Conversation.resume(store);
    const stopped = await session.switchTo(conversation);
    if (stopped.length > 0)
      console.log(
        `[session] stopped background jobs of the previous session: ${stopped.join(
          ", "
        )}`
      );
    console.log(describeResumed(conversation));
  },
};

export const commands: Command[] = [help, compact, context, sessions, resume];

/**
 * Runs `input` if it's a command. Returns false when it should go to the model
 * instead, e.g. a message that starts with a path like /etc/hosts.
 */
export async function runCommand(
  input: string,
  session: AgentSession
): Promise<boolean> {
  const match = input.match(/^\/(\S+)\s*([\s\S]*)$/);
  if (!match) return false;
  const [, name, args] = match as [string, string, string];
  const command = commands.find((c) => c.name === name);
  if (!command) {
    if (!/^[a-z-]+$/.test(name)) return false;
    console.log(`Unknown command /${name}. Type /help for the list.`);
    return true;
  }
  try {
    await command.run(args.trim(), session);
  } catch (err) {
    console.error(`[error] ${err instanceof Error ? err.message : err}`);
  }
  return true;
}

export function describeResumed(conversation: Conversation): string {
  const parts = [`${conversation.entries.length} messages`];
  if (conversation.compaction) parts.push("plus a summary of earlier ones");
  return `[session] resumed ${conversation.id} (${parts.join(", ")})`;
}
