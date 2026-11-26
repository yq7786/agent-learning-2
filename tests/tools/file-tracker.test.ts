import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FileTracker } from "../../src/tools/builtin/file-tracker";
import { makeTempDir } from "./helpers";

describe("FileTracker.forget", () => {
  test("a forgotten file must be read again before it can be modified", async () => {
    const path = join(await makeTempDir(), "a.ts");
    await writeFile(path, "x");
    const tracker = new FileTracker();
    await tracker.markSeen(path);
    await tracker.assertFresh(path);

    tracker.forget(path);
    await expect(tracker.assertFresh(path)).rejects.toThrow("removed from the context");

    await tracker.markSeen(path);
    await tracker.assertFresh(path);
  });

  test("clear() starts over, as for a different conversation", async () => {
    const path = join(await makeTempDir(), "a.ts");
    await writeFile(path, "x");
    const tracker = new FileTracker();
    await tracker.markSeen(path);
    tracker.clear();
    await expect(tracker.assertFresh(path)).rejects.toThrow("has not been read yet");
  });
});
