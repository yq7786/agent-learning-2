import { tool, type ToolSet } from "ai";
import { resolve } from "node:path";
import { runTool, type ExecutionEnv } from "./execute";
import { RWLock } from "./rw-lock";
import { ToolSession } from "./session";
import { createToolSearchTool, TOOL_SEARCH_NAME } from "./tool-search";
import type { ToolDefinition } from "./types";

export interface ToolRegistryOptions {
  cwd?: string;
  /** How many concurrency-safe calls may run at once. */
  maxConcurrency?: number;
}

/**
 * The session's tool catalog. Holds state that must outlive a single
 * `streamText` call: which deferred tools were discovered, the lock that orders
 * tool calls, and the tool session (files read, shell cwd, background jobs).
 *
 * The AI SDK's own `toolSearch` keeps discoveries per generation, and the agent
 * loop starts a new generation every step, so discovery lives here instead.
 */
export class ToolRegistry {
  readonly cwd: string; // 记录项目的根工作目录
  private tools = new Map<string, ToolDefinition>();
  /** 记录已经通过 tool_search 加载过的工具名称
   * Insertion order is discovery order. */
  private discovered = new Set<string>();
  private env: ExecutionEnv; // 保存工具执行过程中共享的运行环境

  constructor({
    cwd = process.cwd(),
    maxConcurrency = 10,
  }: ToolRegistryOptions = {}) {
    this.cwd = cwd;
    this.env = {
      cwd,
      lock: new RWLock(maxConcurrency),
      session: new ToolSession(cwd),
    };
  }

  /** Things the model should hear about before its next step, e.g. a background job exiting. */
  drainNotices(): string[] {
    return this.env.session.shell.drainNotices();
  }

  /** The model no longer has these files' content; paths as the model wrote them. */
  forgetFiles(paths: string[]) {
    for (const p of paths) this.env.session.files.forget(resolve(this.cwd, p));
  }

  /** Tool state for a different conversation: see ToolSession.reset. */
  resetSession(): Promise<string[]> {
    return this.env.session.reset();
  }

  /** Stops background jobs. Synchronous so it can run in a process "exit" handler. */
  dispose() {
    this.env.session.dispose();
  }

  /* ...tools 这里不是展开，而是收集参数。
    它会把传入的多个参数收集成一个数组。
    register(a, b, c);       // 三个独立实参
    register(...[a, b, c]);  // 调用处的 ... 是展开，把数组拆成三个实参
    register(a);             // 只传一个，tools 就是 [a]
  */
  register(...tools: ToolDefinition[]): this {
    for (const t of tools) {
      if (t.name === TOOL_SEARCH_NAME || this.tools.has(t.name))
        throw new Error(`Tool name "${t.name}" is already taken`);
      this.tools.set(t.name, t);
    }
    return this; // this 代表当前 ToolRegistry 实例，所以可以使用 new ToolRegistry().register(xxx)
  }

  /** Enabled deferred tools, discovered or not. */
  deferredTools(): ToolDefinition[] {
    return [...this.tools.values()].filter(
      (t) => t.shouldDefer && isEnabled(t)
    );
  }

  /** Loaded tools join the tool list from the next step on. */
  discover(names: string[]) {
    for (const name of names)
      if (this.tools.has(name)) this.discovered.add(name);
  }

  /** 控制哪些工具进入 prompt
   * The tools to send this step. Call it once per step so tools discovered in
   * the previous step show up.
   *
   * Order is append-only (always-loaded tools, then `tool_search`, then
   * discovered tools in discovery order), so discovering a tool only changes
   * the end of the list and leaves the cached prompt prefix before it intact.
   */
  toolSet(): ToolSet {
    const set: ToolSet = {};
    // 第一步：添加普通工具
    for (const t of this.tools.values())
      if (!t.shouldDefer && isEnabled(t)) set[t.name] = this.wrap(t);

    // 第二步：只要存在可用的延迟工具，就创建并暴露一个 tool_search 工具。这个工具可以让模型搜索和加载原本隐藏的工具。
    if (this.deferredTools().length > 0)
      set[TOOL_SEARCH_NAME] = this.wrap(createToolSearchTool(this));

    // 第三步：添加已经发现的工具
    for (const name of this.discovered) {
      const t = this.tools.get(name)!;
      if (isEnabled(t)) set[name] = this.wrap(t);
    }
    return set;
  }

  // tool 函数是 AI SDK 提供的，用于将自定义工具转换为 AI SDK 工具
  private wrap(t: ToolDefinition) {
    return tool({
      description: t.description,
      inputSchema: t.inputSchema,
      // AI SDK 在执行 executeToolCall 时，会把我们 agent 调用 streamText 里传进去的
      // controller.signal 传到 abortSignal 参数里
      execute: (input, { toolCallId, abortSignal }) =>
        runTool(t, input, { toolCallId, abortSignal }, this.env),
    });
  }
}

function isEnabled(t: ToolDefinition): boolean {
  return t.isEnabled?.() ?? true;
}
