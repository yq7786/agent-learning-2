import { type ModelMessage } from "ai";
import { createInterface } from "node:readline";
import { runAgent } from "./agent/loop";
import { TokenBudget } from "./agent/token-budget";
import { resolveToolsets, ToolRegistry } from "./tools";

async function main() {
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: "\nYou: ",
  });
  const messages: ModelMessage[] = [];
  const budget = new TokenBudget(Number(process.env.TOKEN_BUDGET ?? 200_000));
  // e.g. TOOLSETS=readonly,web
  const toolsetNames = (process.env.TOOLSETS ?? "coding,web").split(",");
  const registry = new ToolRegistry().register(
    ...resolveToolsets(toolsetNames.map((s) => s.trim()).filter(Boolean))
  );
  // Background jobs run in their own process groups, so they'd outlive us otherwise.
  // 用户终止 agent
  process.on("exit", () => registry.dispose());
  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const)
    process.on(signal, () => process.exit(code));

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

    messages.push({ role: "user", content: input });
    process.stdout.write("\nAgent: ");
    try {
      await runAgent(messages, budget, registry);
    } catch (err) {
      console.error(`\n[error] ${err instanceof Error ? err.message : err}`);
    }
    console.log(`\n[tokens] ${budget.summary()}`);
    rl.prompt();
  }

  console.log("Bye!");
  rl.close();
}

main();
