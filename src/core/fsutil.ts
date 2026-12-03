import { randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import { SwitcherError, errorCode } from './errors';

/** Reads a file, refusing symlinks so a planted link cannot redirect reads or writes. Missing → undefined. */
export async function readFileNoFollow(file: string): Promise<{ text: string; mode: number; mtimeMs: number } | undefined> {
  let stat;
  try {
    stat = await fsp.lstat(file);
  } catch (err) {
    if (errorCode(err) === 'ENOENT' || errorCode(err) === 'ENOTDIR') {
      return undefined;
    }
    throw err;
  }
  if (stat.isSymbolicLink()) {
    throw new SwitcherError('REFUSED_SYMLINK', `Refusing to follow a symlink at ${file}`);
  }
  const text = await fsp.readFile(file, 'utf8');
  return { text, mode: stat.mode & 0o777, mtimeMs: stat.mtimeMs };
}

export async function mtimeMs(file: string): Promise<number | undefined> {
  try {
    return (await fsp.lstat(file)).mtimeMs;
  } catch {
    return undefined;
  }
}

const RETRYABLE_RENAME = new Set(['EPERM', 'EACCES', 'EBUSY']);

/**
 * Replaces `file` atomically: write a temp file next to it, flush it, then rename over the target.
 * Readers never see a half-written file. On Windows the rename is retried while another
 * process (Claude Code, an antivirus) briefly holds the target open.
 */
export async function atomicWriteFile(file: string, data: string, mode: number): Promise<void> {
  const dir = path.dirname(file);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });

  const existing = await fsp.lstat(file).catch(() => undefined);
  if (existing?.isSymbolicLink()) {
    throw new SwitcherError('REFUSED_SYMLINK', `Refusing to replace a symlink at ${file}`);
  }

  const temp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const handle = await fsp.open(temp, 'wx', mode);
  try {
    await handle.writeFile(data, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }

  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await fsp.rename(temp, file);
        break;
      } catch (err) {
        if (process.platform !== 'win32' || attempt >= 8 || !RETRYABLE_RENAME.has(errorCode(err) ?? '')) {
          throw err;
        }
        await delay(Math.min(25 * 2 ** attempt, 1000));
      }
    }
    if (process.platform !== 'win32') {
      await fsp.chmod(file, mode);
    }
  } catch (err) {
    await fsp.rm(temp, { force: true }).catch(() => undefined);
    throw err;
  }
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
