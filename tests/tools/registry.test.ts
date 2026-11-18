import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { ToolRegistry } from "../../src/tools/registry";
import { searchTools } from "../../src/tools/tool-search";
import { defineTool, type ToolDefinition } from "../../src/tools/types";
import { callTool, sleep } from "./helpers";

function fakeTool(name: string, extra: Partial<ToolDefinition> = {}): ToolDefinition {
  return defineTool({
    name,
    description: `The ${name} tool`,
    inputSchema: z.object({}),
    execute: async () => `${name} ran`,
    ...extra,
  });
}

describe("tool search", () => {
  const tools = [
    fakeTool("web_fetch", { description: "Fetch a URL", searchHint: "http download page" }),
    fakeTool("mcp__github__list_issues", { description: "List issues in a repository" }),
    fakeTool("mcp__github__create_pull_request", { description: "Open a pull request" }),
    fakeTool("notebookEdit", { description: "Edit a Jupyter notebook cell" }),
  ];
  const names = (ts: ToolDefinition[]) => ts.map((t) => t.name);

  test("select: loads exact names, ignores unknown ones", () => {
    expect(names(searchTools(tools, "select:web_fetch, nope ,notebookEdit"))).toEqual([
      "web_fetch",
      "notebookEdit",
    ]);
  });

  test("a bare tool name is an exact match", () => {
    expect(names(searchTools(tools, "mcp__github__list_issues"))).toEqual([
      "mcp__github__list_issues",
    ]);
  });

  test("keywords rank name hits above hint and description hits", () => {
    expect(names(searchTools(tools, "github issues"))[0]).toBe("mcp__github__list_issues");
    expect(names(searchTools(tools, "download"))).toEqual(["web_fetch"]);
    expect(names(searchTools(tools, "notebook"))).toEqual(["notebookEdit"]); // camelCase split
  });

  test("respects the limit and returns nothing for no match", () => {
    expect(searchTools(tools, "github", 1)).toHaveLength(1);
    expect(searchTools(tools, "kubernetes")).toEqual([]);
  });
});

describe("ToolRegistry", () => {
  test("rejects duplicate and reserved names", () => {
    const registry = new ToolRegistry().register(fakeTool("a"));
    expect(() => registry.register(fakeTool("a"))).toThrow(/already taken/);
    expect(() => registry.register(fakeTool("tool_search"))).toThrow(/already taken/);
  });

  test("deferred tools are hidden until tool_search loads them, then appended", async () => {
    const registry = new ToolRegistry().register(
      fakeTool("read"),
      fakeTool("web_fetch", { shouldDefer: true }),
      fakeTool("web_search", { shouldDefer: true })
    );
    expect(Object.keys(registry.toolSet())).toEqual(["read", "tool_search"]);
    const description = registry.toolSet().tool_search!.description;
    expect(description).toContain("Deferred tools: web_fetch, web_search");

    const out = await callTool(registry, "tool_search", { query: "select:web_search" });
    expect(out).toContain("Loaded 1 tool(s)");
    expect(Object.keys(registry.toolSet())).toEqual(["read", "tool_search", "web_search"]);
    // The listing stays put so the tool definition (and the prompt cache) doesn't change.
    expect(registry.toolSet().tool_search!.description).toBe(description);
    expect(await callTool(registry, "web_search", {})).toBe("web_search ran");
  });

  test("no tool_search when nothing is deferred; disabled tools are invisible", () => {
    const registry = new ToolRegistry().register(
      fakeTool("read"),
      fakeTool("secret", { shouldDefer: true, isEnabled: () => false })
    );
    expect(Object.keys(registry.toolSet())).toEqual(["read"]);
  });

  test("concurrency-safe calls overlap; an unsafe call runs alone, in order", async () => {
    const log: string[] = [];
    const timed = (name: string, safe: boolean, ms: number) =>
      fakeTool(name, {
        isConcurrencySafe: safe,
        execute: async () => {
          log.push(`${name}:start`);
          await sleep(ms);
          log.push(`${name}:end`);
          return name;
        },
      });
    const registry = new ToolRegistry().register(
      timed("read1", true, 30),
      timed("read2", true, 10),
      timed("write", false, 10),
      timed("read3", true, 10)
    );

    // Same as the AI SDK: all calls of a step start together, in model order.
    await Promise.all(["read1", "read2", "write", "read3"].map((n) => callTool(registry, n, {})));
    expect(log).toEqual([
      "read1:start",
      "read2:start",
      "read2:end",
      "read1:end",
      "write:start",
      "write:end",
      "read3:start",
      "read3:end",
    ]);
  });

  test("isConcurrencySafe can depend on the input", async () => {
    let running = 0;
    let peak = 0;
    const registry = new ToolRegistry().register(
      defineTool({
        name: "sh",
        description: "",
        inputSchema: z.object({ readOnly: z.boolean() }),
        isConcurrencySafe: ({ readOnly }) => readOnly,
        execute: async () => {
          peak = Math.max(peak, ++running);
          await sleep(10);
          running--;
          return "";
        },
      })
    );
    await Promise.all([1, 2, 3].map(() => callTool(registry, "sh", { readOnly: true })));
    expect(peak).toBe(3);
    peak = 0;
    await Promise.all([1, 2, 3].map(() => callTool(registry, "sh", { readOnly: false })));
    expect(peak).toBe(1);
  });

  test("a hung tool times out and releases the lock", async () => {
    const registry = new ToolRegistry().register(
      fakeTool("hang", { timeoutMs: 50, execute: () => new Promise<string>(() => {}) }),
      fakeTool("next")
    );
    const hung = callTool(registry, "hang", {});
    const next = callTool(registry, "next", {});
    await expect(hung).rejects.toThrow("hang timed out after 50ms");
    expect(await next).toBe("next ran");
  });

  test("oversized output is spilled; Infinity opts out", async () => {
    const big = "x\n".repeat(50_000);
    const registry = new ToolRegistry().register(
      fakeTool("big", { maxResultChars: 1000, execute: async () => big }),
      fakeTool("pager", { maxResultChars: Infinity, execute: async () => big })
    );
    const out = await callTool(registry, "big", {});
    expect(out.length).toBeLessThan(1500);
    expect(out).toContain("Full output saved to");
    expect(await callTool(registry, "pager", {})).toBe(big);
  });
});
