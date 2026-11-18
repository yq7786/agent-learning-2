import TurndownService from "turndown";
import { z } from "zod";
import { defineTool } from "../types";

const MAX_BYTES = 5 * 1024 * 1024;
const TEXT_TYPES = /^text\/|json|xml|javascript/;

let turndown: TurndownService | undefined;

function htmlToMarkdown(html: string): string {
  if (!turndown) {
    turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
    turndown.remove(["script", "style", "noscript", "iframe", "nav", "footer"]);
  }
  return turndown.turndown(html);
}

export const webFetchTool = defineTool({
  name: "web_fetch",
  description:
    "Fetch a URL over http(s). HTML pages are converted to Markdown; plain text, JSON and XML are returned as-is. Use it to read documentation or a page found with web_search. Long pages are cut, with the full text saved to a file you can read or grep.",
  inputSchema: z.object({
    url: z.string().describe("Full URL including http:// or https://"),
  }),
  isConcurrencySafe: true,
  shouldDefer: true,
  searchHint: "fetch url http https download web page website html markdown documentation",
  timeoutMs: 30_000,
  execute: async ({ url }, ctx) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`Invalid URL: ${url}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      throw new Error(`Only http(s) URLs are supported, got ${parsed.protocol}`);

    const res = await fetch(parsed, {
      signal: ctx.signal,
      headers: {
        "User-Agent": "SuperAgent/0.1",
        Accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5",
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText} for ${res.url}`);
    const type = res.headers.get("content-type") ?? "";
    if (type && !TEXT_TYPES.test(type))
      throw new Error(`${res.url} returned ${type}, which is not text.`);
    if (Number(res.headers.get("content-length") ?? 0) > MAX_BYTES)
      throw new Error(`${res.url} is larger than ${MAX_BYTES} bytes.`);

    const body = await res.text();
    const content = type.includes("html") ? htmlToMarkdown(body) : body;
    return `URL: ${res.url}\n\n${content.trim()}`;
  },
});
