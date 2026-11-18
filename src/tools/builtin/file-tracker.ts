import { stat } from "node:fs/promises";

/**
 * Remembers each file's mtime as of the model's last read or write, so a
 * write is refused when the model never saw the file, or the file changed
 * since (edited by the user, a bash command, another process).
 */
export class FileTracker {
  private seen = new Map<string, number>();

  async markSeen(absPath: string) {
    this.seen.set(absPath, (await stat(absPath)).mtimeMs);
  }

  /** Throws an error meant for the model unless `absPath` is safe to modify. */
  async assertFresh(absPath: string) {
    const seenAt = this.seen.get(absPath);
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
