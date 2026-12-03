import { spawn } from 'node:child_process';

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Set when the process could not be started at all (e.g. ENOENT). */
  error?: NodeJS.ErrnoException;
}

export interface ExecOptions {
  /** Written to stdin; the only way secrets may reach a child process. */
  input?: string;
  timeoutMs?: number;
}

export type Exec = (command: string, args: readonly string[], options?: ExecOptions) => Promise<ExecResult>;

const MAX_OUTPUT_BYTES = 1024 * 1024;

/** Runs a program directly (never through a shell) and collects its output. */
export const execFile: Exec = (command, args, options = {}) =>
  new Promise((resolve) => {
    const child = spawn(command, args, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let size = 0;
    let timedOut = false;
    let settled = false;
    const finish = (result: ExecResult) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(result);
      }
    };
    const collect = (into: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_OUTPUT_BYTES) {
        into.push(chunk);
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, options.timeoutMs ?? 10_000);

    child.stdout.on('data', collect(stdout));
    child.stderr.on('data', collect(stderr));
    child.on('error', (error: NodeJS.ErrnoException) =>
      finish({ code: null, stdout: '', stderr: '', timedOut, error }),
    );
    child.on('close', (code) =>
      finish({
        code,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        timedOut,
      }),
    );
    child.stdin.on('error', () => {
      // The process may exit before reading stdin; the close handler reports the result.
    });
    child.stdin.end(options.input ?? '');
  });
