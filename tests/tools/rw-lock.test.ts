import { describe, expect, test } from "bun:test";
import { RWLock } from "../../src/tools/rw-lock";

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("RWLock", () => {
  test("shared holders run together", async () => {
    const lock = new RWLock();
    const a = await lock.acquire("shared");
    const b = await lock.acquire("shared");
    a();
    b();
  });

  test("[read, write, read]: the second read waits for the write", async () => {
    const lock = new RWLock();
    const log: string[] = [];
    const releaseRead1 = await lock.acquire("shared");
    log.push("read1");

    const write = lock.acquire("exclusive").then((release) => {
      log.push("write");
      return release;
    });
    const read2 = lock.acquire("shared").then((release) => {
      log.push("read2");
      return release;
    });

    await tick();
    expect(log).toEqual(["read1"]); // write waits for read1, read2 queues behind write

    releaseRead1();
    const releaseWrite = await write;
    await tick();
    expect(log).toEqual(["read1", "write"]);

    releaseWrite();
    (await read2)();
    expect(log).toEqual(["read1", "write", "read2"]);
  });

  test("consecutive shared waiters are granted together after a write", async () => {
    const lock = new RWLock();
    const releaseWrite = await lock.acquire("exclusive");
    let granted = 0;
    const readers = [1, 2, 3].map(() =>
      lock.acquire("shared").then((r) => (granted++, r))
    );
    await tick();
    expect(granted).toBe(0);
    releaseWrite();
    const releases = await Promise.all(readers);
    expect(granted).toBe(3);
    releases.forEach((r) => r());
  });

  test("maxReaders caps concurrent shared holders", async () => {
    const lock = new RWLock(2);
    const a = await lock.acquire("shared");
    await lock.acquire("shared");
    let third = false;
    const c = lock.acquire("shared").then((r) => ((third = true), r));
    await tick();
    expect(third).toBe(false);
    a();
    await c;
    expect(third).toBe(true);
  });

  test("an aborted waiter leaves the queue and unblocks those behind it", async () => {
    const lock = new RWLock();
    const releaseRead = await lock.acquire("shared");
    const controller = new AbortController();
    const write = lock.acquire("exclusive", controller.signal);
    let read2 = false;
    const r2 = lock.acquire("shared").then((r) => ((read2 = true), r));

    await tick();
    expect(read2).toBe(false);
    controller.abort(new Error("step cancelled"));
    await expect(write).rejects.toThrow("step cancelled");
    (await r2)();
    expect(read2).toBe(true);
    releaseRead();
  });

  test("release is idempotent", async () => {
    const lock = new RWLock();
    const release = await lock.acquire("shared");
    release();
    release();
    const exclusive = await lock.acquire("exclusive");
    exclusive();
  });

  test("an already-aborted signal rejects without queueing", async () => {
    const lock = new RWLock();
    await expect(lock.acquire("shared", AbortSignal.abort(new Error("gone")))).rejects.toThrow("gone");
    (await lock.acquire("exclusive"))();
  });
});
