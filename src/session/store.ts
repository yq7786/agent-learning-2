import type { ModelMessage } from "ai";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** homedir(): 用户的 home 目录, 比如 /Users/yourname，我的电脑上就是 /Users/haydnqi
 * 默认情况下就是 /Users/haydnqi/.superagent/sessions
 * 设了 SUPERAGENT_HOME=/tmp/aaa 的话，就是 /tmp/aaa/sessions
 */
export const SESSIONS_ROOT = join(
  process.env.SUPERAGENT_HOME ?? join(homedir(), ".superagent"),
  "sessions"
);

// 每个 JSONL session 文件的头部，比如：
// {"type":"session","version":1,"id":"s1","cwd":"/project","createdAt":"..."}
// {"type":"message","id":"m1","timestamp":"...","message":{"role":"user","content":"阅读代码"}}
export interface SessionHeader {
  type: "session";
  version: 1;
  id: string;
  cwd: string;
  createdAt: string;
}

export interface MessageEntry {
  type: "message";
  id: string;
  timestamp: string;
  message: ModelMessage;
}

/** State that has to survive compaction even though the messages carrying it don't. */
export interface CompactionDetails {
  readFiles: string[];
  modifiedFiles: string[];
  /** The latest update_plan checklist, rendered. */
  plan?: string;
}

export interface CompactionEntry {
  type: "compaction";
  id: string;
  timestamp: string;
  summary: string;
  /**
   * First message kept verbatim; every message before it is covered by
   * `summary`. Absent when nothing was kept.
   */
  firstKeptId?: string;
  tokensBefore: number;
  details: CompactionDetails;
}

export type SessionEntry = SessionHeader | MessageEntry | CompactionEntry;

export interface SessionInfo {
  id: string;
  path: string;
  createdAt: Date;
  updatedAt: Date;
  messageCount: number;
  /** The first user message, for picking a session from a list. */
  title: string;
}

/** One directory per project, like Claude Code's ~/.claude/projects/<slug>/.
 * 把路径里不能当目录名用的字符换成 -。
 * \w 是字母、数字和下划线
 * . 和 - 保留
 * /、空格、: 这类字符，连续出现也只换成一个 -。
 * 假设 cwd 工作目录是：/home/alice/projects/my-agent，则 projectDir 返回：
 * ~/.superagent/sessions/-home-alice-projects-my-agent
 * 在 SessionStore.create 里就是:
 * ~/.superagent/sessions/-home-alice-projects-my-agent/session-id.jsonl
 *
 * 每个项目有独立的会话目录，每个 Session 有独立的 JSONL 文件。
 */
export function projectDir(cwd: string, root = SESSIONS_ROOT): string {
  return join(root, cwd.replace(/[^\w.-]+/g, "-"));
}

/**
 * Append-only JSONL transcript of one session. Lines are never rewritten:
 * compaction appends a compaction entry and `replay` works out what the model
 * sees, so the full history stays on disk. A torn last line (crash mid-write)
 * is skipped on read.
 */
export class SessionStore {
  // constructor 为空是因为 TypeScript 看到参数前面的 readonly 或 private，
  // 会自动声明同名属性，并把传入的值赋给它，所以不需要额外写 this.id = id; 这些
  private constructor(
    readonly id: string,
    readonly path: string,
    readonly cwd: string,
    private written: boolean
  ) {}

  /** The file appears with the first entry, so sessions that never got a message leave nothing behind. */
  static create(cwd: string, root = SESSIONS_ROOT): SessionStore {
    const id = randomUUID();
    return new SessionStore(
      id,
      join(projectDir(cwd, root), `${id}.jsonl`),
      cwd,
      false
    );
  }

  /** Opens by full id or a unique prefix of one.
   * 返回的只是 session 的 id 和路径，不会读取文件内容
   */
  static open(
    cwd: string,
    idOrPrefix: string,
    root = SESSIONS_ROOT
  ): SessionStore {
    const matches = listFiles(projectDir(cwd, root)).filter((f) =>
      f.id.startsWith(idOrPrefix)
    );
    if (matches.length === 0)
      throw new Error(`No session matches "${idOrPrefix}"`);
    if (matches.length > 1)
      throw new Error(
        `"${idOrPrefix}" matches ${matches.length} sessions; use more characters`
      );
    const { id, path } = matches[0]!;
    return new SessionStore(id, path, cwd, true);
  }

  /** The most recently written session for this project. */
  static latest(cwd: string, root = SESSIONS_ROOT): SessionStore | undefined {
    const newest = listFiles(projectDir(cwd, root)).sort(
      (a, b) => b.mtime - a.mtime
    )[0];
    return newest && new SessionStore(newest.id, newest.path, cwd, true);
  }

  // 列出当前项目下所有的 session 会话信息（id,路径,创建时间,更新时间,消息数量,标题(第一个用户消息)）
  static list(cwd: string, root = SESSIONS_ROOT): SessionInfo[] {
    return listFiles(projectDir(cwd, root))
      .map(({ id, path, mtime }) => {
        const entries = readEntries(path);
        const header = entries.find((e) => e.type === "session");
        const messages = entries.filter((e) => e.type === "message");
        const first = messages.find((e) => e.message.role === "user")?.message;
        return {
          id,
          path,
          createdAt: new Date(header?.createdAt ?? mtime),
          updatedAt: new Date(mtime),
          messageCount: messages.length,
          title: first ? firstLine(first) : "(empty)",
        };
      })
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  }

  get exists(): boolean {
    return this.written;
  }

  append(entry: MessageEntry | CompactionEntry) {
    // 第一次调用 append 时，创建 JSONL 文件的项目目录
    // recursive: true 表示中间目录不存在也会一并建好
    if (!this.written) {
      // join 会把路径规范化，最后一段 .. 会把文件名 session-id.jsonl 消掉,
      // 因为 mkdirSync 是创建目录，不会创建文件，我们需要先把目录建好，
      // 文件是后面 appendFileSync 时创建的
      mkdirSync(join(this.path, ".."), { recursive: true });
      const header: SessionHeader = {
        type: "session",
        version: 1,
        id: this.id,
        cwd: this.cwd,
        createdAt: new Date().toISOString(),
      };
      // 写入头部
      appendFileSync(this.path, `${JSON.stringify(header)}\n`, "utf8");
      // 标记为已写入，这样以后 open，latest 和 append 打开的是已经存在的文件
      this.written = true;
    }
    appendFileSync(this.path, `${JSON.stringify(entry)}\n`, "utf8");
  }

  /** 读取 JSONL 文件的内容*/
  entries(): SessionEntry[] {
    return this.written ? readEntries(this.path) : [];
  }
}

/** What the model should see: the latest compaction (if any) and the messages it kept or that came after it. 
 * 例子：
  session header
  message m1
  message m2
  message m3
  compaction  firstKeptId = m3     // m1、m2 进摘要，从 m3 起保留
  message m4
  message m5
  compaction  firstKeptId = m5     // 再压一次，从 m5 起保留
  message m6

  扫描结束时 compaction 是第二条，keptFrom 指向 m5。replay 返回的消息是 [m5, m6 和 最后一条压缩 compaction]。
*/
export function replay(entries: SessionEntry[]): {
  messages: MessageEntry[];
  compaction?: CompactionEntry;
} {
  const messages: MessageEntry[] = [];
  let compaction: CompactionEntry | undefined;
  let keptFrom = 0;
  for (const e of entries) {
    // 这里先收集全部消息，包括后来会被摘要盖住的旧消息
    if (e.type === "message") messages.push(e);
    // CompactionEntry 里记录了 firstKeptId，表示从这条起保留，之前的消息会被摘要盖住
    else if (e.type === "compaction") {
      compaction = e;
      const kept = e.firstKeptId
        ? messages.findIndex((m) => m.id === e.firstKeptId)
        : -1;
      keptFrom = kept === -1 ? messages.length : kept;
    }
  }
  return { messages: messages.slice(keptFrom), compaction };
}

/** 读取 JSONL 文件的内容*/
function readEntries(path: string): SessionEntry[] {
  if (!existsSync(path)) return [];
  const entries: SessionEntry[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      // torn write; the rest of the file is still good
      // skip malformed lines
      // 解析失败的行会直接跳过。
      // 这就是 JSONL 的容错性：一行损坏不影响其他行。
    }
  }
  return entries;
}

function listFiles(dir: string) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir) // 只给出文件名，不给出路径前缀
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => {
      const path = join(dir, f); // 拼回完整路径
      return {
        // 去掉末尾 6 个字符 .jsonl
        // 文件名本身就是 SessionStore.create 里的 UUID，所以剩下的就是会话 id
        id: f.slice(0, -".jsonl".length),
        path,
        mtime: statSync(path).mtimeMs, // 文件最后修改时间
      };
    });
}

function firstLine(message: ModelMessage): string {
  const text =
    typeof message.content === "string"
      ? message.content
      : message.content.map((p) => ("text" in p ? p.text : "")).join(" ");
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
}
