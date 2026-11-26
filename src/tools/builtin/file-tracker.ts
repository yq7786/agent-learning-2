import { stat } from "node:fs/promises";

/** 改文件之前，先确认模型看过的还是这一版
 * Remembers each file's mtime as of the model's last read or write, so a
 * write is refused when the model never saw the file, or the file changed
 * since (edited by the user, a bash command, another process).
 */
export class FileTracker {
  private seen = new Map<string, number>();
  /** Read once, but that content has since been cleared from the context. */
  private dropped = new Set<string>();

  /**
   * The model's copy of the file left the context (cleared tool result,
   * compaction), so it must read the file again before modifying it instead
   * of rewriting it from memory.
   */
  forget(absPath: string) {
    if (this.seen.delete(absPath)) this.dropped.add(absPath);
  }

  /** A different conversation takes over; nothing read so far is in its context. */
  clear() {
    this.seen.clear();
    this.dropped.clear();
  }

  async markSeen(absPath: string) {
    this.dropped.delete(absPath);
    // stat(absPath) 获取文件的元数据信息，比如文件大小、创建时间、修改时间等。
    // 返回一个 Promise，所以需要 await。
    // mtimeMs 是修改时间，单位是毫秒。
    this.seen.set(absPath, (await stat(absPath)).mtimeMs);
  }

  /** Throws an error meant for the model unless `absPath` is safe to modify. 
   * 在改一个已经存在的文件之前调用。它做两道检查：
    - 这张表里没有这个路径：模型还没读过它。直接改就是盲改，报错让它先 read_file。
    - 表现在的修改时间和当初记下的不一样：读完之后文件又被改过。可能是你在编辑器里存了盘，也可能是一条 bash 命令改了它。报错让模型重新读，再按新内容改。

  assertFresh 抛出的 Error 会被 AI SDK 的 executeToolCall 接住，
  变成一条 tool-error。 loop.ts 只记录它，不会往外抛。
  下一步 responseMessages 里会有一条 tool 消息，内容就是这句：
  “foo.ts has not been read yet. Read it with read_file before modifying it.”
  */
  async assertFresh(absPath: string) {
    const seenAt = this.seen.get(absPath);
    if (seenAt === undefined && this.dropped.has(absPath))
      throw new Error(
        `Your earlier read of ${absPath} was removed from the context to save space. Read it again before modifying it.`
      );
    if (seenAt === undefined)
      throw new Error(
        `${absPath} has not been read yet. Read it with read_file before modifying it.`
      );
    if ((await stat(absPath)).mtimeMs !== seenAt)
      throw new Error(
        `${absPath} has changed since you last read it. Read it again before modifying it.`
      );
  }
}
