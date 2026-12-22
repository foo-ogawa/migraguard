import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { constants } from 'node:buffer';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * The external tools this project drives — pg_dump, mysqldump, sqlite3, psql —
 * write whole schemas and whole dumps to stdout, and `execFile` kills the child
 * once the captured output passes `maxBuffer`. Its default is 1 MiB, which real
 * schemas exceed, so the limit is raised here to the largest output that can
 * still be handed back as a string at all.
 */
export const CAPTURE_LIMIT_BYTES = constants.MAX_STRING_LENGTH;

/** How long an interrupted command may take to cancel its statement before it is terminated. */
const INTERRUPT_GRACE_MS = 5_000;

export interface CapturedOutput {
  stdout: string;
  stderr: string;
}

export interface CommandResult extends CapturedOutput {
  success: boolean;
}

/**
 * Runs an external command and captures its output. Every command whose output
 * this project reads goes through here, so the capture limit is stated once.
 */
export function runCapturing(
  command: string,
  args: string[],
  env?: Record<string, string>,
  interrupt?: AbortSignal,
): Promise<CapturedOutput> {
  const running = execFileAsync(command, args, { env, maxBuffer: CAPTURE_LIMIT_BYTES });
  return interruptOn(interrupt, running.child, running);
}

/** Runs an external command with `input` on its stdin. A command that cannot be started rejects. */
export function runWithStdin(
  command: string,
  args: string[],
  input: string,
  env?: Record<string, string>,
  interrupt?: AbortSignal,
): Promise<CommandResult> {
  const child = spawn(command, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: env ?? (process.env as Record<string, string>),
  });
  const running = new Promise<CommandResult>((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    // A command that stops reading early (sqlite3 -bail) closes the pipe; its exit code tells the result.
    child.stdin.on('error', () => {});
    child.on('error', reject);
    child.on('close', (code) => resolve({ success: code === 0, stdout, stderr }));
    child.stdin.end(input);
  });
  return interruptOn(interrupt, child, running);
}

/** Whether a command failed because it could not be started, as opposed to exiting with an error. */
export function isStartFailure(err: unknown): boolean {
  const syscall = (err as NodeJS.ErrnoException | undefined)?.syscall;
  return typeof syscall === 'string' && syscall.startsWith('spawn');
}

/**
 * Interrupts the command when `interrupt` aborts. psql and mysql answer SIGINT by
 * cancelling the running statement on the server; SIGTERM ends only the client and
 * leaves the statement running, so it is the fallback.
 */
function interruptOn<T>(
  interrupt: AbortSignal | undefined,
  child: ChildProcess,
  running: Promise<T>,
): Promise<T> {
  if (!interrupt) return running;
  let fallback: NodeJS.Timeout | undefined;
  const stop = (): void => {
    child.kill('SIGINT');
    fallback = setTimeout(() => child.kill('SIGTERM'), INTERRUPT_GRACE_MS);
  };
  if (interrupt.aborted) stop();
  else interrupt.addEventListener('abort', stop, { once: true });
  return running.finally(() => {
    clearTimeout(fallback);
    interrupt.removeEventListener('abort', stop);
  });
}
