/**
 * Durable key-value store in one JSON file (docs/decisions/0003).
 *
 * The whole map lives in memory and is rewritten atomically on every put/delete:
 * write `<file>.tmp`, fsync it, rename it over `<file>`, fsync the directory. A crash leaves
 * either the old or the new file, never a torn one. Values are cloned on the way in and out
 * so callers can't mutate stored state by accident.
 */
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { Store } from "../director";

export class FileStore implements Store {
  readonly file: string;
  /** True when no state file existed at startup (a fresh install). */
  readonly fresh: boolean;
  private data: Record<string, unknown>;
  /** Writes run one after another, never interleaved. */
  private writing: Promise<void> = Promise.resolve();

  constructor(readonly dir: string, name = "state.json") {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = join(dir, name);
    let raw: string | undefined;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    this.fresh = raw === undefined;
    // A corrupt file is a hard error: never silently replace it with an empty state.
    this.data = raw === undefined ? {} : (JSON.parse(raw) as Record<string, unknown>);
  }

  async get<T>(key: string): Promise<T | undefined> {
    const value = this.data[key];
    return value === undefined ? undefined : structuredClone(value as T);
  }

  async put<T>(key: string, value: T): Promise<void> {
    this.data[key] = structuredClone(value);
    await this.persist();
  }

  async delete(key: string): Promise<boolean> {
    if (!(key in this.data)) return false;
    delete this.data[key];
    await this.persist();
    return true;
  }

  /** Waits for any write in progress (shutdown). */
  flush(): Promise<void> {
    return this.writing;
  }

  private persist(): Promise<void> {
    const snapshot = JSON.stringify(this.data, null, 2) + "\n";
    const run = this.writing.then(() => this.writeAtomic(snapshot));
    // Keep the chain alive after a failed write; the caller still sees the error.
    this.writing = run.catch(() => undefined);
    return run;
  }

  private writeAtomic(contents: string): void {
    const tmp = `${this.file}.tmp`;
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeSync(fd, contents);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.file);
    const dirFd = openSync(this.dir, "r");
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  }
}

/**
 * Single-instance guard: a pid file created with O_EXCL. A stale file from a crashed process
 * (pid no longer running) is taken over. Throws if another live process holds it.
 */
export function acquirePidLock(dir: string): () => void {
  const path = join(dir, "groupchat.pid");
  const tryCreate = () => {
    const fd = openSync(path, "wx", 0o600);
    writeSync(fd, `${process.pid}\n`);
    closeSync(fd);
  };
  try {
    tryCreate();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const holder = Number.parseInt(readFileSync(path, "utf8"), 10);
    if (Number.isInteger(holder) && holder !== process.pid && isRunning(holder)) {
      throw new Error(`another groupchat process (pid ${holder}) is using ${dir}`);
    }
    const fd = openSync(path, "w", 0o600);
    writeSync(fd, `${process.pid}\n`);
    closeSync(fd);
  }
  return () => {
    try {
      if (Number.parseInt(readFileSync(path, "utf8"), 10) === process.pid) {
        // Best effort; a stale file is handled on the next start.
        unlinkSync(path);
      }
    } catch {
      /* already gone */
    }
  };
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
