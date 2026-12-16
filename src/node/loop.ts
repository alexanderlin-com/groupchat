/**
 * The run loop and its one-slot alarm (docs/decisions/0003).
 *
 * `LoopAlarms` holds one pending wake-up time. `runLoop` sleeps until it is due, clears it and
 * runs the Director's alarm() through `Serial`, which also runs every control command
 * (HTTP routes, `!chat`). So steps never overlap each other or a control command, and
 * NovelAI is only ever called from one step at a time (CLAUDE.md hard rule #1).
 */
import type { Alarms } from "../director";

export class LoopAlarms implements Alarms {
  private at: number | null = null;
  private wake?: () => void;

  async get(): Promise<number | null> {
    return this.at;
  }
  async set(at: number): Promise<void> {
    this.at = at;
    this.wake?.();
  }
  async clear(): Promise<void> {
    this.at = null;
    this.wake?.();
  }

  /** Returns and clears the alarm if it is due, else undefined. */
  takeDue(now: number): number | undefined {
    if (this.at === null || this.at > now) return undefined;
    const due = this.at;
    this.at = null;
    return due;
  }

  /** Resolves when the alarm is due, the alarm changes, or `interrupt()` is called. */
  sleep(now: number): Promise<void> {
    return new Promise((resolve) => {
      const delay = this.at === null ? undefined : Math.max(0, this.at - now);
      const timer = delay === undefined ? undefined : setTimeout(done, delay);
      function done() {
        if (timer) clearTimeout(timer);
        resolve();
      }
      this.wake = () => {
        this.wake = undefined;
        done();
      };
    });
  }

  interrupt(): void {
    this.wake?.();
  }
}

/** Runs async tasks strictly one at a time, in call order. */
export class Serial {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task);
    this.tail = result.catch(() => undefined);
    return result;
  }

  /** Resolves when everything queued so far has finished. */
  idle(): Promise<void> {
    return this.tail.then(() => undefined);
  }
}

export interface LoopStats {
  /** When the current step started (undefined between steps). */
  stepStartedAt?: number;
  lastStepAt?: number;
  steps: number;
}

/** Runs due alarms until `shouldStop()` is true. Never throws; a failing step is logged. */
export async function runLoop(
  alarms: LoopAlarms,
  serial: Serial,
  step: () => Promise<void>,
  stats: LoopStats,
  shouldStop: () => boolean
): Promise<void> {
  while (!shouldStop()) {
    if (alarms.takeDue(Date.now()) !== undefined) {
      stats.stepStartedAt = Date.now();
      try {
        await serial.run(step);
      } catch (err) {
        console.error(`Step failed: ${err instanceof Error ? err.stack : err}`);
      } finally {
        stats.stepStartedAt = undefined;
        stats.lastStepAt = Date.now();
        stats.steps++;
      }
      continue;
    }
    await alarms.sleep(Date.now());
  }
}
