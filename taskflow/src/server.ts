import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { type Config, configFile, ROOT, stateDir, taskDir } from './config.ts';
import { reviewFor } from './matrix.ts';
import { commits } from './ops.ts';
import { pathsIn } from './paths.ts';
import { tasks } from './store.ts';

const DOC = /^(spec|report|packet|decisions|feedback-\d+|check-summary|check-changes)\.md$|^(gate|setup|integrate)\.log$|^(review|check)-\d+\.txt$|^check-\d+\.json$/;

// Read at startup, so a server can tell that the code or config on disk is newer than what it runs.
const src = join(ROOT, 'src');
const VERSION = String(Math.max(...[...(readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts')).map((f) => join(src, f)), configFile()].filter(existsSync).map((f) => statSync(f).mtimeMs)));
type About = { app: string; version: string; pid: number; state: string };

async function running(port: number): Promise<About | null> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/about`, { signal: AbortSignal.timeout(2000) });
    const about = (await r.json()) as About;
    return about.app === 'taskflow' ? about : null;
  } catch { return null; }
}

/** Starts the UI unless it is already up, replacing one that runs older code. Any session can call it. */
export async function startUi(db: DatabaseSync, c: Config, port: number, flow?: string, open = false): Promise<void> {
  if (flow) tasks(db, flow);
  const url = `http://127.0.0.1:${port}/${flow ? `?flow=${encodeURIComponent(flow)}` : ''}`;
  const ready = (how: string) => {
    console.log(`taskflow UI ${how}: ${url}`);
    if (open) spawnSync('open', [url]);
  };
  const about = await running(port);
  if (about && about.state !== stateDir()) throw new Error(`port ${port} shows another taskflow state (${about.state}); use --port`);
  if (about?.version === VERSION) return ready('already running');
  if (about) process.kill(about.pid);
  for (let attempt = 1; ; attempt++) {
    try {
      const server = createUi(db, c);
      await new Promise<void>((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve));
      return ready(about ? 'restarted with the latest version' : 'started');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
      // The old server may need a moment to let go, or another session may have just won the race.
      if ((await running(port))?.version === VERSION) return ready('already running');
      if (attempt >= (about ? 20 : 3)) throw new Error(`port ${port} is in use by something else, or by a taskflow UI from before this version; stop it or use --port`);
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

/** Read-only, on this machine only. */
function createUi(db: DatabaseSync, c: Config) {
  return createServer((req, res) => {
    const send = (status: number, type: string, body: string) =>
      res.writeHead(status, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }).end(body);
    try {
      // A web page elsewhere could point its own hostname here, so only answer to local names.
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? '')) return send(403, 'text/plain', 'local only');
      if (req.method !== 'GET') return send(405, 'text/plain', 'read-only');
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/') return send(200, 'text/html', readFileSync(join(ROOT, 'src/ui.html'), 'utf8'));
      if (url.pathname === '/api/about') return send(200, 'application/json', JSON.stringify({ app: 'taskflow', version: VERSION, pid: process.pid, state: stateDir() } satisfies About));
      if (url.pathname === '/api/flows') return send(200, 'application/json', JSON.stringify(db.prepare('SELECT * FROM flows ORDER BY created_at DESC').all()));
      const flow = url.searchParams.get('flow') ?? '';
      if (url.pathname === '/api/flow') {
        const list = tasks(db, flow).map((t) => {
          const dir = taskDir(t.flow, t.id);
          return {
            ...t, dir, review: reviewFor(t.category, t.actual_complexity ?? t.complexity, !!t.sensitive),
            docs: existsSync(dir) ? readdirSync(dir).filter((f) => DOC.test(f)).sort() : [],
          };
        });
        return send(200, 'application/json', JSON.stringify({
          flow: db.prepare('SELECT * FROM flows WHERE id = ?').get(flow), tasks: list, commits: commits(c, flow),
          findings: db.prepare('SELECT * FROM findings WHERE flow = ? ORDER BY task, round, n').all(flow),
          events: db.prepare('SELECT * FROM events WHERE flow = ? ORDER BY id DESC LIMIT 200').all(flow),
        }));
      }
      if (url.pathname === '/api/doc' || url.pathname === '/api/paths') {
        const t = tasks(db, flow).find((x) => x.id === url.searchParams.get('task'));
        const name = url.searchParams.get('name') ?? '';
        const file = t && DOC.test(name) ? join(taskDir(t.flow, t.id), name) : '';
        if (file && existsSync(file) && url.pathname === '/api/paths') {
          const root = t!.worktree && existsSync(t!.worktree) ? t!.worktree : c.repos[t!.repo].path;
          return send(200, 'application/json', JSON.stringify(pathsIn(readFileSync(file, 'utf8'), root)));
        }
        return file && existsSync(file) ? send(200, 'text/plain', readFileSync(file, 'utf8')) : send(404, 'text/plain', 'not found');
      }
      return send(404, 'text/plain', 'not found');
    } catch (e) { return send(500, 'text/plain', (e as Error).message); }
  });
}
