import { describe, expect, test } from "bun:test";
import { PromptPipe, type PromptContext, type PromptSection } from "../../src/prompt/pipe";
import { createPromptPipe, dateChange } from "../../src/prompt/sections";
import { ToolRegistry } from "../../src/tools";
import { makeTempDir } from "../tools/helpers";

const ctx = (now = new Date("2026-11-23T10:00:00Z")): PromptContext => ({
  cwd: "/tmp",
  now,
  registry: new ToolRegistry({ cwd: "/tmp" }),
});

describe("PromptPipe", () => {
  test("the system prompt is rendered once, then frozen", () => {
    let n = 0;
    const counter: PromptSection = { name: "n", kind: "static", render: () => `render ${++n}` };
    const pipe = new PromptPipe().use(counter, { name: "off", kind: "static", render: () => null });
    expect(pipe.system(ctx())).toBe("render 1");
    expect(pipe.system(ctx())).toBe("render 1");
  });

  test("dynamic sections are delivered once per change, never in the system prompt", () => {
    const start = new Date("2026-11-23T10:00:00Z");
    const pipe = new PromptPipe().use({ name: "s", kind: "static", render: () => "S" }, dateChange(start));
    expect(pipe.system(ctx(start))).toBe("S");
    expect(pipe.reminders(ctx(start))).toEqual([]);

    const tomorrow = new Date("2026-11-24T09:00:00Z");
    expect(pipe.reminders(ctx(tomorrow))).toEqual(["The date has changed. Today's date is now 2026-11-24."]);
    expect(pipe.reminders(ctx(tomorrow))).toEqual([]);
  });

  test("the default pipe picks up AGENTS.md and environment, with no clock time", async () => {
    const cwd = await makeTempDir();
    await Bun.write(`${cwd}/AGENTS.md`, "Use tabs.");
    const system = createPromptPipe().system({ ...ctx(), cwd, registry: new ToolRegistry({ cwd }) });
    expect(system).toContain("Use tabs.");
    expect(system).toContain(`Working directory: ${cwd}`);
    expect(system).toContain("Today's date: 2026-11-23");
    expect(system).not.toMatch(/\d{2}:\d{2}:\d{2}/);
  });
});
