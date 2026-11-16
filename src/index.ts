import { type ModelMessage } from "ai";
import { createInterface } from "node:readline";
import { runAgent } from "./agent/loop";
import { TokenBudget } from "./agent/token-budget";

async function main() {
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: "\nYou: ",
  });
  const messages: ModelMessage[] = [];
  const budget = new TokenBudget(Number(process.env.TOKEN_BUDGET ?? 200_000));

  rl.prompt();
  for await (const line of rl) {
    const input = line.trim();
    if (input === "exit") break;
    if (!input) {
      rl.prompt();
      continue;
    }

    messages.push({ role: "user", content: input });
    process.stdout.write("\nAgent: ");
    try {
      await runAgent(messages, budget);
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
