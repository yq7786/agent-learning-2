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
  private readers = 0; // 代表当前有几个共享锁持有者
  private writer = false; // 代表当前是否有独占锁持有者
  private queue: Waiter[] = [];

  /** `maxReaders` caps how many shared holders run at once. */
  constructor(private readonly maxReaders = Infinity) {}

  /**
   * Resolves to a release function. The caller's place in line is taken
   * synchronously, before the first await, so call order is queue order.
   * If `signal` aborts while waiting, the waiter leaves the queue and this rejects.
   */
  async acquire(mode: LockMode, signal?: AbortSignal): Promise<() => void> {
    /* 
    signal?.throwIfAborted() 等价于 if (signal?.aborted) throw signal.reason;

    throwIfAborted() 是语言自带的同一句话，写成一个方法：
    已经取消，就 throw signal.reason。
    在 async 函数里，这个 throw 会让 acquire 返回的 Promise 失败。
    */
    signal?.throwIfAborted();
    if (this.queue.length === 0 && this.canTake(mode)) {
      this.take(mode);
      return this.releaser(mode);
    }

    // 这里的 new Promise 会停住这次 acquire，直到有人调用 resolve() 或 reject()
    // 第 51–66 行先全部执行：建好 waiter、推进 queue、挂上取消监听。
    // 然后 await 看到这个 Promise 还没结果，就把 acquire 暂停在这一行。第 68 行先不执行。
    // resolve()  在 waiter 的 grant() 里被调用
    // 能唤醒这次 acquire 的，就是 pump()
    await new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        mode,
        grant: () => {
          // 轮到他时要调用的函数。里面先摘掉取消监听，再 resolve()，让停住的 await 继续往下走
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

  // 每次调用 releaser()，都会生成一个记住自己是否已经释放的函数。
  private releaser(mode: LockMode): () => void {
    // 防止 2 次调用 releaser() ，现在只是为了满足测试需求，实际使用其实不会调用2次
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (mode === "exclusive") this.writer = false;
      else this.readers--;
      this.pump();
    };
  }

  /** 唤醒等待的请求
   * Grants from the head of the queue until the head has to wait. Ownership is
   * taken here, at grant time, so a woken waiter never has to re-check.
   */
  private pump() {
    while (this.queue.length > 0 && this.canTake(this.queue[0]!.mode)) {
      const next = this.queue.shift()!;
      this.take(next.mode);
      // 调用 grant() 唤醒等待的请求
      next.grant();
    }
  }
}
