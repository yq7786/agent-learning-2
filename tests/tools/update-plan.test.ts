import { expect, test } from "bun:test";
import { updatePlanTool } from "../../src/tools/builtin/update-plan";
import { makeCtx, run } from "./helpers";

const ctx = makeCtx(process.cwd());

test("renders the plan as a checklist", async () => {
  const out = await run(
    updatePlanTool,
    {
      plan: [
        { step: "Read the code", status: "completed" },
        { step: "Write the fix", status: "in_progress" },
        { step: "Run the tests", status: "pending" },
      ],
    },
    ctx
  );
  expect(out).toBe(
    "Plan updated (1/3 done):\n[x] Read the code\n[>] Write the fix\n[ ] Run the tests"
  );
});

test("rejects more than one in_progress step", async () => {
  const plan = [
    { step: "a", status: "in_progress" as const },
    { step: "b", status: "in_progress" as const },
  ];
  await expect(run(updatePlanTool, { plan }, ctx)).rejects.toThrow("at most one");
});
