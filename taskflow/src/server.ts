import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { type Config, ROOT, taskDir } from './config.ts';
import { reviewFor } from './matrix.ts';
import { tasks } from './store.ts';

const DOC = /^(spec|report|packet|decisions|feedback-\d+)\.md$|^(gate|setup|integrate)\.log$|^review-\d+\.txt$/;

/** Read-only, on this machine only. */
export function serve(db: DatabaseSync, c: Config, port: number) {
  const server = createServer((req, res) => {
    const send = (status: number, type: string, body: string) =>
      res.writeHead(status, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }).end(body);
    try {
      // A web page elsewhere could point its own hostname here, so only answer to local names.
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? '')) return send(403, 'text/plain', 'local only');
      if (req.method !== 'GET') return send(405, 'text/plain', 'read-only');
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/') return send(200, 'text/html', readFileSync(join(ROOT, 'src/ui.html'), 'utf8'));
      if (url.pathname === '/api/flows') return send(200, 'application/json', JSON.stringify(db.prepare('SELECT * FROM flows ORDER BY created_at DESC').all()));
      const flow = url.searchParams.get('flow') ?? '';
      if (url.pathname === '/api/flow') {
        const list = tasks(db, flow).map((t) => {
          const dir = taskDir(t.flow, t.id);
          return {
            ...t, review: reviewFor(t.category, t.actual_complexity ?? t.complexity, !!t.sensitive),
            docs: existsSync(dir) ? readdirSync(dir).filter((f) => DOC.test(f)).sort() : [],
          };
        });
        return send(200, 'application/json', JSON.stringify({
          flow: db.prepare('SELECT * FROM flows WHERE id = ?').get(flow), tasks: list,
          findings: db.prepare('SELECT * FROM findings WHERE flow = ? ORDER BY task, round, n').all(flow),
          events: db.prepare('SELECT * FROM events WHERE flow = ? ORDER BY id DESC LIMIT 200').all(flow),
        }));
      }
      if (url.pathname === '/api/doc') {
        const t = tasks(db, flow).find((x) => x.id === url.searchParams.get('task'));
        const name = url.searchParams.get('name') ?? '';
        const file = t && DOC.test(name) ? join(taskDir(t.flow, t.id), name) : '';
        return file && existsSync(file) ? send(200, 'text/plain', readFileSync(file, 'utf8')) : send(404, 'text/plain', 'not found');
      }
      return send(404, 'text/plain', 'not found');
    } catch (e) { return send(500, 'text/plain', (e as Error).message); }
  });
  server.listen(port, '127.0.0.1', () => console.log(`taskflow UI: http://127.0.0.1:${(server.address() as { port: number }).port}`));
  return server;
}
