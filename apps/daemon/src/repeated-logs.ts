import type { DaemonLogLevel } from "@emsd/core";

const REPEAT_LOG_INTERVAL_MS = 60_000;
const MAX_TRACKED_MESSAGES = 512;

interface RepeatedMessage {
  level: DaemonLogLevel;
  message: string;
  lastEmittedAt: number;
  lastSeenAt: number;
  repeats: number;
}

export class RepeatedDaemonLogs {
  private readonly messages = new Map<string, RepeatedMessage>();

  constructor(
    private readonly emit: (level: DaemonLogLevel, message: string) => void,
    private readonly intervalMs = REPEAT_LOG_INTERVAL_MS,
  ) {}

  report(
    level: DaemonLogLevel,
    message: string,
    now = performance.now(),
  ): boolean {
    const key = `${level}:${message}`;
    const previous = this.messages.get(key);

    if (previous) {
      // Keep recently active messages in the bounded tracker.
      this.messages.delete(key);
      this.messages.set(key, previous);
      previous.lastSeenAt = now;
      if (
        previous.repeats === 0 &&
        now - previous.lastEmittedAt >= this.intervalMs
      ) {
        previous.lastEmittedAt = now;
        this.emit(level, message);
        return true;
      }
      previous.repeats += 1;
      return this.emitSummary(previous, now);
    }

    if (this.messages.size >= MAX_TRACKED_MESSAGES) {
      const oldest = this.messages.keys().next().value;
      if (oldest !== undefined) this.messages.delete(oldest);
    }
    this.messages.set(key, {
      level,
      message,
      lastEmittedAt: now,
      lastSeenAt: now,
      repeats: 0,
    });
    this.emit(level, message);
    return true;
  }

  flush(now = performance.now()): void {
    for (const [key, entry] of this.messages) {
      this.emitSummary(entry, now);
      if (
        now - entry.lastSeenAt >= 2 * this.intervalMs &&
        entry.repeats === 0
      ) {
        this.messages.delete(key);
      }
    }
  }

  private emitSummary(entry: RepeatedMessage, now: number): boolean {
    if (entry.repeats === 0 || now - entry.lastEmittedAt < this.intervalMs) {
      return false;
    }

    const count = entry.repeats;
    entry.repeats = 0;
    entry.lastEmittedAt = now;
    this.emit(
      entry.level,
      `${entry.message} (repeated ${count} more ${count === 1 ? "time" : "times"})`,
    );
    return true;
  }
}
