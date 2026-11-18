import type { ToolSet } from "ai";
import { createHash } from "node:crypto";

export interface LoopDetectionOptions {
  /** How many recent tool calls to look at. */
  windowSize: number;
  /** Consecutive identical results for the same call (other calls may be interleaved). */
  noProgressWarn: number;
  noProgressCritical: number;
  /** Same call repeated, regardless of result (polling, re-reading). */
  sameCallWarn: number;
  sameCallCritical: number;
  /** A,B,A,B... alternation. Only escalates to critical when results stay unchanged. */
  pingPongWarn: number;
  pingPongCritical: number;
}

// Sized so every level is reachable within MAX_STEPS (20) of one turn.
export const DEFAULT_LOOP_DETECTION: LoopDetectionOptions = {
  windowSize: 30, // 表示最近 30 条被记录的 工具调用
  noProgressWarn: 3,
  noProgressCritical: 5,
  sameCallWarn: 5,
  sameCallCritical: 10,
  pingPongWarn: 6,
  pingPongCritical: 10,
};

export type LoopVerdict =
  | { level: "ok" }
  | { level: "warn" | "critical"; kind: string; message: string };

// 排除掉 level: "ok" 的类型
export type LoopAlert = Exclude<LoopVerdict, { level: "ok" }>;

interface ToolRecord {
  name: string;
  callHash: string;
  resultHash: string;
}

interface Finding {
  level: "warn" | "critical";
  kind: string;
  message: string;
  /** Dedupe key for warnings. */
  key: string;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object")
    return JSON.stringify(value) ?? "";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.keys(value)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify((value as any)[k])}`);
  return `{${entries.join(",")}}`;
}

function hash(value: unknown): string {
  return createHash("sha256")
    .update(stableStringify(value))
    .digest("hex")
    .slice(0, 16);
}

const CHANGE_APPROACH =
  "Try a different approach, or stop and explain what is blocking you.";

/**
 * Critical verdicts come from `guard()` before a tool runs, so the looping call
 * is never executed. Warnings come from `record()` after it runs. Both are
 * queued until `drain()`.
 */
export class LoopDetector {
  private history: ToolRecord[] = [];
  private warned = new Set<string>(); // 避免重复警告
  /* 存储 warn 和 critical 警报，等待 drain() 返回。
  因为 LoopDetector 的职责是检测和报告，而不是管理整个 Agent 的生命周期。
  所以它把警报放进 queued，等待 runAgent() 统一处理。
  这是一个非常重要的职责分离设计。
  */
  private queued: LoopAlert[] = [];

  constructor(private opts: LoopDetectionOptions = DEFAULT_LOOP_DETECTION) {}

  /**
   * Call before running a tool. The result isn't known yet, so this assumes the
   * call returns what it returned last time — exactly the case a loop is.
   */
  guard(name: string, input: unknown): LoopVerdict {
    const callHash = hash({ name, input });
    const previous = this.history.findLast((r) => r.callHash === callHash);
    const predicted = {
      name,
      callHash,
      resultHash: previous?.resultHash ?? "",
    };
    /* 构造假设历史。 predicted 假设这次 tool call 会返回和上次相同 callHash 有相同的结果
    这个设计能在严重循环发生之前提前阻止调用，但它也有代价。
    例如某个命令已经四次返回 not ready，第五次本来就会变成 ready。
    但因为第五次在执行前被拦截，检测器并不知道这次实际可能成功。
    所以这套设计偏向于避免重复执行，而不是保证每次都能发现环境变化。
    */
    const history = [...this.history, predicted].slice(-this.opts.windowSize);

    // 这里的 .find() 只寻找 第一个 critical
    const finding = findings(history, this.opts).find(
      (f) => f.level === "critical"
    );
    if (!finding) return { level: "ok" };
    /*
    它会做两件事：
    第一，将警报放入 queued，等待 runAgent() 处理。
    第二，立即返回 critical，让 guardTools 知道不应该执行原始工具。
    最重要的结论：guard() 只做预测判断，不会执行工具，也不会把预测记录加入真正的 this.history。
    因此，被阻止的 Tool Call 不会成为一次真实的执行记录。
    */
    const verdict = toVerdict(finding);
    this.queued.push(verdict);
    return verdict;
  }

  // 和 guard() 最大的区别是：record() 在工具执行之后调用
  // 因此它拿到的是真实结果，而不是预测结果
  record(name: string, input: unknown, result: unknown) {
    this.history.push({
      name,
      callHash: hash({ name, input }),
      resultHash: hash(result),
    });
    if (this.history.length > this.opts.windowSize) this.history.shift();

    /* 同一种 Warning 不应该每次 record() 都重复返回。
      例如：
      第 3 次：warn
      第 4 次：warn
      第 5 次：warn
      第 6 次：warn
      如果每次都向 AI 发送相同警告，就会产生大量重复信息。因此需要 warned：防止重复发送 Warning
    */
    const warning = findings(this.history, this.opts).find(
      (f) => f.level === "warn" && !this.warned.has(f.key)
    );
    if (warning) {
      this.warned.add(warning.key);
      this.queued.push(toVerdict(warning));
    }
  }

  /** Verdicts raised since the last drain, critical first. */
  drain(): LoopAlert[] {
    const verdicts = this.queued.sort(
      (a, b) => Number(b.level === "critical") - Number(a.level === "critical")
    );
    this.queued = [];
    return verdicts;
  }
}

/** 把三个算法的检测结果汇总, Every threshold the latest record crosses, critical first. */
function findings(history: ToolRecord[], o: LoopDetectionOptions): Finding[] {
  const last = history.at(-1);
  if (!last) return [];

  const sameCall = history.filter((r) => r.callHash === last.callHash).length;
  const noProgress = noProgressStreak(history, last);
  const pingPong = pingPongRun(history);

  const all: Array<Finding & { hit: boolean }> = [
    {
      hit: noProgress >= o.noProgressCritical,
      level: "critical",
      kind: "no-progress",
      message: `This would be call #${noProgress} of \`${
        last.name
      }\` with the same arguments, and the previous ${
        noProgress - 1
      } all returned the same result.`,
      key: `no-progress:${last.callHash}`,
    },
    {
      hit: pingPong.length >= o.pingPongCritical && pingPong.stable,
      level: "critical",
      kind: "ping-pong",
      message: `This would be alternation #${pingPong.length} between the same two tool calls, with unchanged results.`,
      key: `ping-pong:${pingPong.pairKey}`,
    },
    {
      hit: sameCall >= o.sameCallCritical,
      level: "critical",
      kind: "same-call",
      message: `This would be call #${sameCall} of \`${last.name}\` with identical arguments.`,
      key: `same-call:${last.callHash}`,
    },
    {
      hit: noProgress >= o.noProgressWarn,
      level: "warn",
      kind: "no-progress",
      message: `You have called \`${last.name}\` with the same arguments ${noProgress} times in a row and got the same result each time. This is not making progress. ${CHANGE_APPROACH}`,
      key: `no-progress:${last.callHash}`,
    },
    {
      hit: pingPong.length >= o.pingPongWarn,
      level: "warn",
      kind: "ping-pong",
      message: `You are alternating between the same two tool calls (${pingPong.length} times). ${CHANGE_APPROACH}`,
      key: `ping-pong:${pingPong.pairKey}`,
    },
    {
      hit: sameCall >= o.sameCallWarn,
      level: "warn",
      kind: "same-call",
      message: `You have called \`${last.name}\` with identical arguments ${sameCall} times. If you are waiting for something to change, consider whether it ever will. ${CHANGE_APPROACH}`,
      key: `same-call:${last.callHash}`,
    },
  ];
  /*
  这是两步操作：
  - filter() 只保留 hit === true 的结果。
  - map() 去掉每个结果中的 hit 字段，留下 level、kind、message 和 key。

  findings() 并不是只返回一个判断结果，它可能返回多个同时成立的条件。
  例如，一个调用既可能符合 no-progress，也可能符合 same-call。
  代码按照严重程度和预设的类型顺序组织这些条件：
  critical no-progress
  critical ping-pong
  critical same-call

  warn no-progress
  warn ping-pong
  warn same-call

  后面的 guard() 和 record() 再根据自己的职责选择其中的结果。
  */
  return all.filter((f) => f.hit).map(({ hit, ...f }) => f);
}

/**
 * How many times in a row this call returned the same result. Other calls in
 * between don't break the streak; a different result for this call does.
 * No Progress 的倒序检查
  最新一次调用是 A，结果为 Result 1
  - A → Result 1        计数 +1
  - C → Result 3         跳过
  - A → Result 1        计数 +1
  - B → Result 2         跳过
  - A → Result 1        计数 +1

  最终 noProgress = 3
 */
function noProgressStreak(history: ToolRecord[], last: ToolRecord): number {
  let n = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const r = history[i]!;
    if (r.callHash !== last.callHash) continue;
    if (r.resultHash !== last.resultHash) break;
    n++;
  }
  return n;
}

/** Trailing A,B,A,B... run, and whether each side kept returning the same result. */
function pingPongRun(h: ToolRecord[]): {
  length: number;
  stable: boolean;
  pairKey: string;
} {
  const a = h.at(-1);
  const b = h.at(-2);
  if (!a || !b || a.callHash === b.callHash)
    return { length: 0, stable: false, pairKey: "" };
  /* 为什么要排序？
  因为 A → B → A → B 和：B → A → B → A 是等价的。 这个 pairKey 后面主要用于 Warning 去重。
  */
  const pairKey = [a.callHash, b.callHash].sort().join("|");
  let length = 0;
  let stable = true; // stable 表示交替过程中，每个 Tool Call 是否始终返回相同结果。
  for (let i = h.length - 1; i >= 0; i--) {
    const expected = length % 2 === 0 ? a : b;
    const r = h[i]!;
    if (r.callHash !== expected.callHash) break;
    // 因为虽然 Result 发生变化，但调用顺序仍然是： A → B → A → B → A，
    // 它仍然是 Ping-Pong，只不过可能是有进展的 Ping-Pong。
    if (r.resultHash !== expected.resultHash) stable = false;
    length++;
  }
  return { length, stable, pairKey };
}

function toVerdict({ level, kind, message }: Finding): LoopAlert {
  return { level, kind, message };
}

type AnyExecute = (input: unknown, options: unknown) => unknown;

/**
 * Wraps each tool so `detector` vets the call before it runs and records the
 * result after. A blocked call returns an error to the model instead of running.
 * Streaming tools (execute returning an AsyncIterable) are not supported.
 */
export function guardTools<T extends ToolSet>(
  tools: T,
  detector: LoopDetector
): T {
  const guarded: Record<string, unknown> = {};
  for (const [name, t] of Object.entries(tools)) {
    const execute = t.execute as AnyExecute | undefined;
    guarded[name] = !execute
      ? t
      : {
          ...t,
          execute: async (input: unknown, options: unknown) => {
            const verdict = detector.guard(name, input);
            if (verdict.level === "critical") {
              return {
                error: `Blocked by loop detection, the tool was not run. ${verdict.message} ${CHANGE_APPROACH}`,
              };
            }
            try {
              const output = await execute(input, options);
              detector.record(name, input, output);
              return output;
            } catch (err) {
              detector.record(name, input, { error: String(err) });
              throw err;
            }
          },
        };
  }
  return guarded as T;
}
