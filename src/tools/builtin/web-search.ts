import { z } from "zod";
import { defineTool } from "../types";

interface TavilyResponse {
  results?: Array<{ title: string; url: string; content: string }>;
}

export const webSearchTool = defineTool({
  name: "web_search",
  description:
    "Search the web. Returns the top results with title, URL and a content snippet; use web_fetch to read a result in full.",
  inputSchema: z.object({
    query: z.string().min(1),
    max_results: z.number().int().min(1).max(10).optional().describe("Default 5"),
  }),
  isConcurrencySafe: true,
  shouldDefer: true,
  searchHint: "web search internet google online lookup latest news",
  isEnabled: () => Boolean(process.env.TAVILY_API_KEY),
  timeoutMs: 30_000,
  execute: async ({ query, max_results = 5 }, ctx) => {
    const res = await fetch("https://api.tavily.com/search", {
      method: "POST",
      signal: ctx.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${process.env.TAVILY_API_KEY}`,
      },
      body: JSON.stringify({ query, max_results }),
    });
    if (!res.ok)
      throw new Error(`Tavily search failed: HTTP ${res.status} ${await res.text()}`);
    const { results = [] } = (await res.json()) as TavilyResponse;
    if (results.length === 0) return `No results for "${query}".`;
    return results
      .map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.content}`)
      .join("\n\n");
  },
});
