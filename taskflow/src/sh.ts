import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';

export function run(cmd: string, args: string[], cwd?: string, input?: string): string {
  const r = spawnSync(cmd, args, { cwd, input, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd} ${args.slice(0, 4).join(' ')} failed (${r.status}): ${(r.stderr || r.stdout).trim().slice(-2000)}`);
  return r.stdout;
}
export const git = (cwd: string, ...args: string[]) => run('git', args, cwd).trim();
export const tryGit = (cwd: string, ...args: string[]) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : undefined;
};

/** Runs a shell command, appending its output to a log. Resolves to the exit status. */
export function logged(command: string, cwd: string, log: string, env: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const out = createWriteStream(log, { flags: 'a' });
    out.write(`\n$ ${command}\n`);
    const p = spawn('bash', ['-c', command], { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    p.stdout.pipe(out, { end: false });
    p.stderr.pipe(out, { end: false });
    p.on('error', reject);
    p.on('close', (code) => out.end(`[exit ${code}]\n`, () => resolve(code ?? 1)));
  });
}
