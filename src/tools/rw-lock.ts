export type LockMode = "shared" | "exclusive";

interface Waiter {
  mode: LockMode;
  grant: () => void;
}

/**
 * Fair read-write lock: waiters are served strictly in arrival order, so a
 * queued exclusive call also holds back shared calls that arrive after it.
 *
 * That ordering is the point. For tool calls `[read A, edit A, read A]` the
 * second read must not overtake the edit, which a reader-preferring lock (any
 * reader may enter while no writer *holds* the lock) would allow.
 *
 * Same policy as tokio's RwLock, which Codex uses for parallel tool calls.
 */
export class RWLock {
  private readers = 0;
  private writer = false;
  private queue: Waiter[] = [];

  /** `maxReaders` caps how many shared holders run at once. */
  constructor(private readonly maxReaders = Infinity) {}

  /**
   * Resolves to a release function. The caller's place in line is taken
   * synchronously, before the first await, so call order is queue order.
   * If `signal` aborts while waiting, the waiter leaves the queue and this rejects.
   */
  async acquire(mode: LockMode, signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.queue.length === 0 && this.canTake(mode)) {
      this.take(mode);
      return this.releaser(mode);
    }

    await new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        mode,
        grant: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
      };
      const onAbort = () => {
        this.queue.splice(this.queue.indexOf(waiter), 1);
        // The waiter that left may have been the one blocking those behind it.
        this.pump();
        reject(signal!.reason);
      };
      this.queue.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    return this.releaser(mode);
  }

  private canTake(mode: LockMode): boolean {
    if (this.writer) return false;
    return mode === "exclusive"
      ? this.readers === 0
      : this.readers < this.maxReaders;
  }

  private take(mode: LockMode) {
    if (mode === "exclusive") this.writer = true;
    else this.readers++;
  }

  private releaser(mode: LockMode): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (mode === "exclusive") this.writer = false;
      else this.readers--;
      this.pump();
    };
  }

  /**
   * Grants from the head of the queue until the head has to wait. Ownership is
   * taken here, at grant time, so a woken waiter never has to re-check.
   */
  private pump() {
    while (this.queue.length > 0 && this.canTake(this.queue[0]!.mode)) {
      const next = this.queue.shift()!;
      this.take(next.mode);
      next.grant();
    }
  }
}
