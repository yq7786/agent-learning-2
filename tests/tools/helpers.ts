import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolRegistry } from "../../src/tools/registry";
import { ToolSession } from "../../src/tools/session";
import type { ToolContext, ToolDefinition } from "../../src/tools/types";

export async function makeTempDir(): Promise<string> {
  // realpath: macOS tmpdir is a symlink (/var -> /private/var).
  return realpath(await mkdtemp(join(tmpdir(), "superagent-test-")));
}

export function makeCtx(cwd: string, session = new ToolSession(cwd)): ToolContext {
  return { toolCallId: "test", signal: new AbortController().signal, cwd, session };
}

/** Runs a tool directly, without the registry's lock/timeout/truncation. */
export function run<I>(tool: ToolDefinition<I>, input: I, ctx: ToolContext) {
  return tool.execute(input, ctx);
}

/** Runs a tool the way the AI SDK would, through the registry pipeline. */
export async function callTool(
  registry: ToolRegistry,
  name: string,
  input: unknown,
  toolCallId = `call-${name}`
): Promise<string> {
  const t = registry.toolSet()[name];
  if (!t?.execute) throw new Error(`${name} is not in the current tool set`);
  return (await t.execute(input, { toolCallId, messages: [] })) as string;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Polls until `check` returns something truthy. */
export async function waitFor<T>(
  check: () => T | Promise<T>,
  timeoutMs = 5_000
): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await sleep(25);
  }
}
