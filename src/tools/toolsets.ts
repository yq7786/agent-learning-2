import { bashTool } from "./builtin/bash";
import { bashStopTool } from "./builtin/bash-stop";
import { editFileTool } from "./builtin/edit-file";
import { globTool } from "./builtin/glob";
import { grepTool } from "./builtin/grep";
import { readFileTool } from "./builtin/read-file";
import { updatePlanTool } from "./builtin/update-plan";
import { webFetchTool } from "./builtin/web-fetch";
import { webSearchTool } from "./builtin/web-search";
import { writeFileTool } from "./builtin/write-file";
import type { ToolDefinition } from "./types";

export const toolsets = {
  /** Look but don't touch, e.g. for a planning mode. */
  readonly: [readFileTool, globTool, grepTool, updatePlanTool],
  coding: [
    readFileTool,
    writeFileTool,
    editFileTool,
    globTool,
    grepTool,
    bashTool,
    bashStopTool,
    updatePlanTool,
  ],
  /** Deferred: loaded through tool_search when needed. */
  web: [webFetchTool, webSearchTool],
} satisfies Record<string, ToolDefinition[]>;

export type ToolsetName = keyof typeof toolsets;

/** Union of the named toolsets, without duplicates, in first-mention order.
 * 它接收工具包名称，返回具体的工具定义。
 * resolveToolsets(["coding", "web"]) 会返回 ["coding", "web"] 工具包中的所有工具定义。
 */
export function resolveToolsets(names: string[]): ToolDefinition[] {
  const tools = new Set<ToolDefinition>();
  for (const name of names) {
    if (!Object.hasOwn(toolsets, name))
      throw new Error(
        `Unknown toolset "${name}". Available: ${Object.keys(toolsets).join(
          ", "
        )}`
      );
    for (const t of toolsets[name as ToolsetName]) tools.add(t);
  }
  return [...tools];
}
