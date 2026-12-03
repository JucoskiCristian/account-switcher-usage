import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import { SwitcherError, errorCode } from './errors';
import { delay } from './fsutil';

export interface LockOptions {
  /** How long to wait for another holder. */
  timeoutMs?: number;
  /** A lock not refreshed for this long belongs to a crashed window and is taken over. */
  staleMs?: number;
}

/**
 * A lock shared by every VS Code window on the machine (each window runs its own copy of
 * the extension). `mkdir` is atomic on every platform, so the directory itself is the lock.
 */
export class DirectoryLock {
  constructor(
    private readonly dir: string,
    private readonly options: LockOptions = {},
  ) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const deadline = Date.now() + (this.options.timeoutMs ?? 15_000);
    for (;;) {
      if (await this.tryAcquire()) {
        return this.holding(fn);
      }
      if (Date.now() > deadline) {
        throw new SwitcherError('LOCK_TIMEOUT', 'Another VS Code window is busy switching accounts');
      }
      await delay(100 + Math.random() * 100);
    }
  }

  /** Runs `fn` only if the lock is free right now. */
  async tryRun<T>(fn: () => Promise<T>): Promise<T | undefined> {
    return (await this.tryAcquire()) ? this.holding(fn) : undefined;
  }

  private async holding<T>(fn: () => Promise<T>): Promise<T> {
    const staleMs = this.options.staleMs ?? 30_000;
    const heartbeat = setInterval(() => {
      const now = new Date();
      fsp.utimes(this.dir, now, now).catch(() => undefined);
    }, staleMs / 3);
    try {
      return await fn();
    } finally {
      clearInterval(heartbeat);
      await fsp.rm(this.dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async tryAcquire(): Promise<boolean> {
    await fsp.mkdir(path.dirname(this.dir), { recursive: true });
    try {
      await fsp.mkdir(this.dir);
      return true;
    } catch (err) {
      if (errorCode(err) !== 'EEXIST') {
        throw err;
      }
    }
    const stat = await fsp.stat(this.dir).catch(() => undefined);
    if (stat && Date.now() - stat.mtimeMs > (this.options.staleMs ?? 30_000)) {
      await fsp.rm(this.dir, { recursive: true, force: true }).catch(() => undefined);
    }
    return false;
  }
}
