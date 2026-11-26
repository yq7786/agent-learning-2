import { describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { ContextManager, contextOptions } from "../../src/context/manager";
import { Conversation } from "../../src/session/conversation";
import { SessionStore } from "../../src/session/store";
import { call, result, say, user } from "../context/helpers";
import { makeTempDir } from "../tools/helpers";

const CWD = "/work/project";

async function freshStore() {
  const root = await makeTempDir();
  return { root, store: SessionStore.create(CWD, root) };
}

describe("SessionStore", () => {
  test("writes nothing until the first message", async () => {
    const { store } = await freshStore();
    new Conversation(store).flush();
    expect(existsSync(store.path)).toBe(false);
  });

  test("round-trips messages through resume", async () => {
    const { root, store } = await freshStore();
    const conversation = new Conversation(store);
    conversation.append(user("hello"), say("hi"));
    conversation.flush();

    const resumed = Conversation.resume(SessionStore.open(CWD, store.id.slice(0, 8), root));
    expect(resumed.messages()).toEqual([user("hello"), say("hi")]);
    expect(resumed.entries.map((e) => e.id)).toEqual(conversation.entries.map((e) => e.id));
  });

  test("resume restores the summary and only the kept messages; the file keeps everything", async () => {
    const { root, store } = await freshStore();
    const conversation = new Conversation(store);
    const manager = new ContextManager(
      conversation,
      async () => ({ text: "<summary>S</summary>" }),
      contextOptions(100_000),
      () => {}
    );
    conversation.append(user("first"), say("a"));
    await manager.compact("manual");
    conversation.append(user("second"), say("b"));
    conversation.flush();

    const resumed = Conversation.resume(SessionStore.latest(CWD, root)!);
    const messages = resumed.messages();
    expect(messages).toHaveLength(3);
    expect(messages[0]!.content).toContain("<summary>\nS\n</summary>");
    expect(messages.slice(1)).toEqual([user("second"), say("b")]);
    expect(readFileSync(store.path, "utf8")).toContain('"first"');
  });

  test("a torn last line is skipped and a dangling tool call gets a result", async () => {
    const { store } = await freshStore();
    const conversation = new Conversation(store);
    conversation.append(user("run it"), call("c1", "bash", { command: "make" }));
    conversation.flush();
    appendFileSync(store.path, '{"type":"message","id":"x","message":{"ro');

    const resumed = Conversation.resume(store);
    const last = resumed.messages().at(-1)!;
    expect(last.role).toBe("tool");
    expect(JSON.stringify(last)).toContain("session ended before this tool call finished");
  });

  test("lists sessions newest first with a title", async () => {
    const { root, store } = await freshStore();
    const a = new Conversation(store);
    a.append(user("first session"));
    a.flush();
    await Bun.sleep(10);
    const b = new Conversation(SessionStore.create(CWD, root));
    b.append(user("second session\nmore lines"));
    b.flush();

    const list = SessionStore.list(CWD, root);
    expect(list.map((s) => s.title)).toEqual(["second session", "first session"]);
    expect(SessionStore.latest(CWD, root)!.id).toBe(b.id!);
  });
});

describe("Conversation", () => {
  test("reminders join the unsent user message, or become their own once it's sent", () => {
    const conversation = new Conversation();
    conversation.append(user("do it"));
    conversation.remind(["note A"]);
    expect(conversation.messages()).toEqual([
      user("do it\n\n<system-reminder>note A</system-reminder>"),
    ]);

    conversation.flush();
    conversation.remind(["note B"]);
    expect(conversation.messages().at(-1)).toEqual(user("<system-reminder>note B</system-reminder>"));
  });

  test("estimates from the last reported size plus what was added since", () => {
    const conversation = new Conversation();
    conversation.append(user("q"), call("c", "bash", { command: "ls" }));
    conversation.recordUsage(5_000);
    expect(conversation.estimateTokens(0)).toBe(5_000);

    conversation.append(result("c", "bash", "x".repeat(4_000)));
    expect(conversation.estimateTokens(0)).toBeGreaterThan(6_000);
  });

  test("edits to sent messages come off the reported size", () => {
    const conversation = new Conversation();
    conversation.append(user("q"), call("c", "bash", { command: "ls" }), result("c", "bash", "x".repeat(4_000)), say("ok"));
    conversation.recordUsage(10_000);
    conversation.edit((entries) => {
      const part = (entries[2]!.message.content as any[])[0];
      part.output = { type: "text", value: "cleared" };
    });
    expect(conversation.estimateTokens(0)).toBeLessThan(9_100);
  });
});
