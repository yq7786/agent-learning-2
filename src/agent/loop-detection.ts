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
  windowSize: 30,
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

interface ToolRecord {
  name: string;
  callHash: string;
  resultHash: string;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.keys(value)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify((value as any)[k])}`);
  return `{${entries.join(",")}}`;
}

function hash(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex").slice(0, 16);
}

const CHANGE_APPROACH =
  "Try a different approach, or stop and explain what is blocking you.";

export class LoopDetector {
  private history: ToolRecord[] = [];
  private warned = new Set<string>();

  constructor(private opts: LoopDetectionOptions = DEFAULT_LOOP_DETECTION) {}

  record(name: string, input: unknown, result: unknown) {
    this.history.push({
      name,
      callHash: hash({ name, input }),
      resultHash: hash(result),
    });
    if (this.history.length > this.opts.windowSize) this.history.shift();
  }

  check(): LoopVerdict {
    const last = this.history.at(-1);
    if (!last) return { level: "ok" };
    const o = this.opts;

    const sameCall = this.history.filter((r) => r.callHash === last.callHash).length;
    const noProgress = this.noProgressStreak(last);
    const pingPong = this.pingPong();

    if (noProgress >= o.noProgressCritical) {
      return critical(
        "no-progress",
        `\`${last.name}\` returned the same result ${noProgress} times in a row for the same arguments.`,
      );
    }
    if (pingPong.length >= o.pingPongCritical && pingPong.stable) {
      return critical(
        "ping-pong",
        `Alternated between the same two tool calls ${pingPong.length} times with unchanged results.`,
      );
    }
    if (sameCall >= o.sameCallCritical) {
      return critical(
        "same-call",
        `\`${last.name}\` was called ${sameCall} times with identical arguments.`,
      );
    }

    const warnings: Array<[hit: boolean, key: string, kind: string, message: string]> = [
      [
        noProgress >= o.noProgressWarn,
        last.callHash,
        "no-progress",
        `You have called \`${last.name}\` with the same arguments ${noProgress} times in a row and got the same result each time. This is not making progress. ${CHANGE_APPROACH}`,
      ],
      [
        pingPong.length >= o.pingPongWarn,
        pingPong.pairKey,
        "ping-pong",
        `You are alternating between the same two tool calls (${pingPong.length} times). ${CHANGE_APPROACH}`,
      ],
      [
        sameCall >= o.sameCallWarn,
        last.callHash,
        "same-call",
        `You have called \`${last.name}\` with identical arguments ${sameCall} times. If you are waiting for something to change, consider whether it ever will. ${CHANGE_APPROACH}`,
      ],
    ];
    for (const [hit, subject, kind, message] of warnings) {
      const key = `${kind}:${subject}`;
      if (hit && !this.warned.has(key)) {
        this.warned.add(key);
        return { level: "warn", kind, message };
      }
    }
    return { level: "ok" };
  }

  /**
   * How many times in a row this call returned the same result. Other calls in
   * between don't break the streak; a different result for this call does.
   */
  private noProgressStreak(last: ToolRecord): number {
    let n = 0;
    for (let i = this.history.length - 1; i >= 0; i--) {
      const r = this.history[i]!;
      if (r.callHash !== last.callHash) continue;
      if (r.resultHash !== last.resultHash) break;
      n++;
    }
    return n;
  }

  /** Trailing A,B,A,B... run, and whether each side kept returning the same result. */
  private pingPong(): { length: number; stable: boolean; pairKey: string } {
    const h = this.history;
    const a = h.at(-1);
    const b = h.at(-2);
    if (!a || !b || a.callHash === b.callHash) return { length: 0, stable: false, pairKey: "" };
    const pairKey = [a.callHash, b.callHash].sort().join("|");
    let length = 0;
    let stable = true;
    for (let i = h.length - 1; i >= 0; i--) {
      const expected = length % 2 === 0 ? a : b;
      const r = h[i]!;
      if (r.callHash !== expected.callHash) break;
      if (r.resultHash !== expected.resultHash) stable = false;
      length++;
    }
    return { length, stable, pairKey };
  }

}

function critical(kind: string, message: string): LoopVerdict {
  return { level: "critical", kind, message };
}
