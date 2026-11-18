import type { Tool } from "ai";
import type { ToolSession } from "./session";

/** Zod schemas, `jsonSchema(...)` (for MCP later), anything the AI SDK accepts. */
export type InputSchema<INPUT> = Tool<INPUT>["inputSchema"];

export interface ToolContext {
  toolCallId: string;
  /** Aborted when the step is cancelled or the tool exceeds its timeout. */
  signal: AbortSignal;
  /** The project root. Relative paths resolve against it, whatever bash `cd`ed to. */
  cwd: string;
  session: ToolSession;
}

export interface ToolDefinition<INPUT = any> {
  name: string; // 工具的唯一名称，例如 read_file
  description: string;
  inputSchema: InputSchema<INPUT>;
  /** Returns the text the model sees. Throw an Error to report a failure to the model.
   * ctx 是系统提供的执行环境，定义在上面 ToolContext
   * session 用于获取跨工具共享的状态，例如哪些文件已经读过、哪些 Bash 后台任务正在运行。
   */
  execute: (input: INPUT, ctx: ToolContext) => Promise<string>;

  /**
   * Whether this call may run alongside other concurrency-safe calls.
   * Omitted means false, so a tool that forgets to declare it runs alone.
   */
  isConcurrencySafe?: boolean | ((input: INPUT) => boolean);
  /** Kept out of the tool list until `tool_search` loads it. */
  shouldDefer?: boolean;
  /** Extra keywords for `tool_search`; never shown to the model. */
  searchHint?: string;
  /** Longer output is spilled to a file. `Infinity` for tools that page their own output. */
  maxResultChars?: number;
  timeoutMs?: number;
  /** Checked every step. A disabled tool is neither listed nor searchable. */
  isEnabled?: () => boolean;
}

/** Identity function that infers `INPUT` from `inputSchema`.
 * defineTool 在运行时什么都不做，原样返回传入的对象。
 * 它只在写工具的那一刻，让 TypeScript 从 inputSchema 推出 INPUT，再用这个类型去检查 execute 和 isConcurrencySafe 的类型。
 *
 */
export function defineTool<INPUT>(
  tool: ToolDefinition<INPUT>
): ToolDefinition<INPUT> {
  return tool;
}
