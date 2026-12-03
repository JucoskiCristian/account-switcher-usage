import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { isObject } from './types';

export interface ContextUse {
  tokens: number;
  model: string;
}

const TAIL_BYTES = 1024 * 1024;
const MAX_NAME = 200;

/** Claude Code's folder name for a project's transcripts. */
export function projectFolderName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

/** Reads how full the context is from the transcripts of the project's most recent session. */
export class ContextReader {
  private cached?: { file: string; mtimeMs: number; size: number; use: ContextUse | undefined };

  constructor(private readonly projectsDir: string) {}

  async read(cwds: readonly string[]): Promise<ContextUse | undefined> {
    const newest = await this.newestTranscript(cwds);
    if (!newest) {
      return undefined;
    }
    const c = this.cached;
    if (c && c.file === newest.file && c.mtimeMs === newest.mtimeMs && c.size === newest.size) {
      return c.use;
    }
    const tail = await readTail(newest.file, newest.size);
    // A tail of nothing but one huge entry says nothing new about the same session.
    const use = lastContextUse(tail) ?? (c?.file === newest.file ? c.use : undefined);
    this.cached = { ...newest, use };
    return use;
  }

  private async newestTranscript(cwds: readonly string[]) {
    const wanted = new Set(cwds.map((cwd) => projectFolderName(cwd).toLowerCase()));
    const folders = (await fs.readdir(this.projectsDir).catch(() => [] as string[])).filter((name) => {
      const lower = name.toLowerCase();
      return wanted.has(lower) || [...wanted].some((w) => w.length > MAX_NAME && lower.startsWith(`${w.slice(0, MAX_NAME)}-`));
    });
    let best: { file: string; mtimeMs: number; size: number } | undefined;
    for (const folder of folders) {
      const dir = path.join(this.projectsDir, folder);
      for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
        // Files named agent-* are sub-agents, which have a context of their own.
        if (!name.endsWith('.jsonl') || name.startsWith('agent-')) {
          continue;
        }
        const file = path.join(dir, name);
        const stat = await fs.stat(file).catch(() => undefined);
        if (stat?.isFile() && (!best || stat.mtimeMs > best.mtimeMs)) {
          best = { file, mtimeMs: stat.mtimeMs, size: stat.size };
        }
      }
    }
    return best;
  }
}

async function readTail(file: string, size: number): Promise<string> {
  const handle = await fs.open(file, 'r').catch(() => undefined);
  if (!handle) {
    return '';
  }
  try {
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, size - length);
    return buffer.toString('utf8', 0, bytesRead);
  } catch {
    return '';
  } finally {
    await handle.close();
  }
}

/** The context size at the last reply of the main conversation. */
export function lastContextUse(transcript: string): ContextUse | undefined {
  const lines = transcript.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"usage"')) {
      continue;
    }
    let entry: unknown;
    try {
      entry = JSON.parse(lines[i]);
    } catch {
      continue; // cut off at either end of the tail
    }
    if (!isObject(entry) || entry.type !== 'assistant' || entry.isSidechain === true || !isObject(entry.message)) {
      continue;
    }
    const { model, usage } = entry.message;
    if (typeof model !== 'string' || model.startsWith('<') || !isObject(usage)) {
      continue;
    }
    const tokens = count(usage.input_tokens) + count(usage.cache_read_input_tokens) + count(usage.cache_creation_input_tokens);
    if (tokens > 0) {
      return { tokens, model };
    }
  }
  return undefined;
}

const SMALL = 200_000;
const LARGE = 1_000_000;

/** The transcript does not say how big the context window is, so it follows from the model. */
export function contextWindow(use: ContextUse, setting: string): number {
  if (setting === '200k') {
    return SMALL;
  }
  if (setting === '1m' || use.tokens > SMALL || /\[1m\]/i.test(use.model)) {
    return LARGE;
  }
  const match = /(fable|mythos|opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?!\d)/i.exec(use.model);
  if (!match) {
    return SMALL;
  }
  const version = Number(match[2]) + Number(match[3] ?? 0) / 100;
  switch (match[1].toLowerCase()) {
    case 'opus':
    case 'sonnet':
      return version >= 4.06 ? LARGE : SMALL;
    case 'haiku':
      return version >= 5.05 ? LARGE : SMALL;
    default:
      return LARGE;
  }
}

/** 141881 -> "141k" style counts, the way Claude Code rounds them. */
export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  }
  return tokens >= 1000 ? `${Math.floor(tokens / 1000)}k` : String(tokens);
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}
