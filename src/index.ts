import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { runAgent } from "./agent/loop";
import { AgentSession } from "./agent/session";
import { UsageTracker } from "./agent/usage";
import { describeResumed, runCommand } from "./commands";
import { Conversation } from "./session/conversation";
import { SessionStore } from "./session/store";
import { resolveToolsets, ToolRegistry } from "./tools";

/** `--continue` picks up the latest session in this directory, `--resume <id>` a specific one. */
function openConversation(cwd: string): Conversation {
  const { values } = parseArgs({
    options: {
      continue: { type: "boolean", short: "c" },
      resume: { type: "string", short: "r" },
    },
  });
  const store = values.resume
    ? SessionStore.open(cwd, values.resume)
    : values.continue
    ? SessionStore.latest(cwd)
    : undefined;
  if (!store) {
    if (values.continue) console.log("[session] nothing to continue; starting a new session");
    const conversation = new Conversation(SessionStore.create(cwd));
    console.log(`[session] new session ${conversation.id}`);
    return conversation;
  }
  const conversation = Conversation.resume(store);
  console.log(describeResumed(conversation));
  return conversation;
}

async function main() {
  const usage = new UsageTracker();
  // e.g. TOOLSETS=readonly,web
  const toolsetNames = (process.env.TOOLSETS ?? "coding,web").split(",");
  const registry = new ToolRegistry().register(
    ...resolveToolsets(toolsetNames.map((s) => s.trim()).filter(Boolean))
  );
  // Builds the system prompt, which runs git synchronously. Under Bun a sync
  // child process started after readline is listening stops stdin for good,
  // so this has to come before createInterface.
  const session = new AgentSession(registry, usage, openConversation(registry.cwd));
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: "\nYou: ",
  });

  // Background jobs run in their own process groups, so they'd outlive us otherwise.
  // 用户终止 agent
  process.on("exit", () => {
    session.conversation.flush();
    registry.dispose();
    if (session.conversation.store?.exists)
      console.log(`\n[session] saved. Resume with: bun start --resume ${session.conversation.id}`);
  });
  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const)
    process.on(signal, () => process.exit(code));

  console.log("Type /help for commands, exit to quit.");
  rl.prompt();
  for await (const line of rl) {
    const input = line.trim();
    if (input === "exit") break;
    /*
      用户每按一次回车，循环体就执行一次，
      line 就是这一行文字（不含末尾的换行）。

      如果用户直接按回车（空行），就再打一次 You: 
      然后 continue 等下一行。
    */
    if (!input) {
      rl.prompt();
      continue;
    }
    if (await runCommand(input, session)) {
      rl.prompt();
      continue;
    }

    session.conversation.append({ role: "user", content: input });
    process.stdout.write("\nAgent: ");
    try {
      await runAgent(session);
    } catch (err) {
      console.error(`\n[error] ${err instanceof Error ? err.message : err}`);
    }
    console.log(`\n[tokens] ${usage.summary()}`);
    rl.prompt();
  }

  console.log("Bye!");
  rl.close();
  process.exit(0);
}

main();
