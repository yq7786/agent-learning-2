import { z } from "zod";
import type { ToolRegistry } from "./registry";
import { defineTool, type ToolDefinition } from "./types";

export const TOOL_SEARCH_NAME = "tool_search";

/**
 * Deferred tools are listed by name only. The list covers every deferred tool,
 * discovered or not, so this description stays the same as tools get loaded.
 */
export function createToolSearchTool(registry: ToolRegistry) {
  const names = registry.deferredTools().map((t) => t.name);
  return defineTool({
    name: TOOL_SEARCH_NAME,
    description: [
      "Load deferred tools so you can call them. A deferred tool cannot be called until it is loaded; once loaded it is callable from your next step.",
      'Query forms: "select:name1,name2" loads those exact tools; anything else is a keyword search over tool names and descriptions.',
      `Deferred tools: ${names.join(", ")}`,
    ].join("\n\n"),
    inputSchema: z.object({
      query: z
        .string()
        .min(1)
        .describe(
          '"select:<name>[,<name>...]" or keywords, e.g. "fetch web page"'
        ),
      max_results: z.number().int().min(1).max(20).optional(),
    }),
    isConcurrencySafe: true,
    execute: async ({ query, max_results = 5 }) => {
      const matches = searchTools(registry.deferredTools(), query, max_results);
      if (matches.length === 0)
        return `No deferred tool matched "${query}". Deferred tools: ${names.join(
          ", "
        )}`;
      registry.discover(matches.map((t) => t.name));
      const list = matches
        .map((t) => `- ${t.name}: ${t.description.split("\n")[0]}`)
        .join("\n");
      return `Loaded ${matches.length} tool(s); call them directly from your next step:\n${list}`;
    },
  });
}

/** Exact selection via `select:a,b` or a bare tool name; otherwise ranked keyword search. */
export function searchTools(
  tools: ToolDefinition[],
  query: string,
  limit = 5
): ToolDefinition[] {
  const q = query.trim();
  const byName = new Map(tools.map((t) => [t.name, t]));

  if (/^select:/i.test(q)) {
    const names = q
      .slice("select:".length)
      .split(",")
      .map((s) => s.trim());
    return [...new Set(names)].flatMap((n) => byName.get(n) ?? []);
  }
  const exact = byName.get(q);
  if (exact) return [exact];

  const terms = [...new Set(tokenize(q))];
  return tools
    .map((t) => ({ t, score: score(t, terms) }))
    .filter((m) => m.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((m) => m.t);
}

/** Name hits weigh most, then the hidden search hint, then the description. */
function score(tool: ToolDefinition, terms: string[]): number {
  const name = tokenize(tool.name);
  const hint = tokenize(tool.searchHint ?? "");
  const description = tokenize(tool.description);
  let total = 0;
  for (const term of terms) {
    if (name.includes(term)) total += 3;
    else if (term.length >= 3 && name.some((w) => w.startsWith(term)))
      total += 2;
    if (hint.includes(term)) total += 2;
    if (description.includes(term)) total += 1;
  }
  return total;
}

/** Splits snake_case, camelCase, `mcp__server__tool` and prose into lowercase words.
 * 比如 web_search 就变成 web search
 */
function tokenize(text: string): string[] {
  return (
    text
      .replace(/([a-z\d])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}
