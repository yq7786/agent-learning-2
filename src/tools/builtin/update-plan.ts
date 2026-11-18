import { z } from "zod";
import { defineTool } from "../types";

const MARKS = { pending: "[ ]", in_progress: "[>]", completed: "[x]" } as const;

/**
 * Codex's update_plan: one tool that resends the whole plan each time. The plan
 * lives in the conversation (the latest call's arguments), not in tool state.
 */
export const updatePlanTool = defineTool({
  name: "update_plan",
  description:
    "Keep a short checklist for a task that takes several steps. Send the whole plan every time; it replaces the previous one. While working, keep exactly one step in_progress and mark each step completed as soon as it is done. Skip this for tasks of only a step or two.",
  inputSchema: z.object({
    explanation: z.string().optional().describe("Why the plan changed, if it did"),
    plan: z
      .array(
        z.object({
          step: z.string().min(1),
          status: z.enum(["pending", "in_progress", "completed"]),
        })
      )
      .min(1),
  }),
  isConcurrencySafe: true,
  execute: async ({ plan }) => {
    const active = plan.filter((s) => s.status === "in_progress").length;
    if (active > 1)
      throw new Error(`${active} steps are in_progress; at most one may be. Send the plan again.`);
    const done = plan.filter((s) => s.status === "completed").length;
    return [
      `Plan updated (${done}/${plan.length} done):`,
      ...plan.map((s) => `${MARKS[s.status]} ${s.step}`),
    ].join("\n");
  },
});
