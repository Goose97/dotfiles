import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { stateDir } from './config.ts';
import { CATEGORIES, type Level, reviewFor } from './matrix.ts';

export type Status =
  | 'draft' | 'planned' | 'running' | 'blocked' | 'reported' | 'gate_failed' | 'gate_passed'
  | 'inbox' | 'ai_review' | 'triage' | 'approved' | 'integrated' | 'cancelled';

/** The only moves a task can make. Integration re-checks the commit on top of this. */
const MOVES: Record<Status, Status[]> = {
  draft: ['planned', 'cancelled'],
  // An integration task goes straight to integrated: the human checks feat/FLOW and records the result with verify.
  planned: ['draft', 'running', 'integrated', 'cancelled'],
  // ai_review and triage from the work stages: `drop` takes the task back to the commit the human accepted.
  running: ['reported', 'blocked', 'ai_review', 'triage', 'cancelled'],
  blocked: ['running', 'reported', 'ai_review', 'triage', 'cancelled'],
  reported: ['gate_passed', 'gate_failed', 'running', 'ai_review', 'triage', 'cancelled'],
  gate_failed: ['running', 'reported', 'ai_review', 'triage', 'cancelled'],
  gate_passed: ['inbox', 'ai_review', 'running', 'triage', 'cancelled'],
  inbox: ['ai_review', 'running', 'triage', 'cancelled'],
  ai_review: ['triage', 'running', 'cancelled'],
  triage: ['approved', 'running', 'inbox', 'cancelled'],
  approved: ['integrated', 'running', 'inbox', 'cancelled'],
  integrated: [],
  cancelled: [],
};

export type Task = {
  flow: string; id: string; repo: string; title: string; category: string;
  complexity: Level; actual_complexity: Level | null; sensitive: number; status: Status;
  tests: string; branch: string | null; worktree: string | null; base_sha: string | null;
  head_sha: string | null; accepted_sha: string | null; reviewed_sha: string | null; merged_sha: string | null;
  /** The last commit `check` read, so that the next round reads only what changed since. */
  checked_sha: string | null;
  contract_version: number | null; round: number; session_id: string | null;
  /** The implementer's tab while it is open: a handle that only the hooks can read (hooks.ts). */
  tab: string | null;
  /** The implementer this task's session belongs to, fixed when it starts. */
  harness: string | null; model: string | null;
  deps: string[]; ready: boolean; stale: boolean;
};
/** One point, optionally with sub-points. */
export type Item = string | { text: string; items: string[] };
export type Section = { title: string; text?: string; code?: string[]; lang?: string; items?: Item[] };
export type PlanTask = {
  id: string; repo: string; title: string; category: string; complexity: Level; sensitive?: boolean;
  deps?: string[]; goal: string; scope: { in: Item[]; out: Item[] }; sections?: Section[];
  /** A name from the config's `models`, to choose the implementer instead of routing it. */
  implementer?: string;
  done_when: string[]; stop_if?: string[]; tests?: string[]; notes?: Item[];
};
export type Plan = { flow: string; title: string; questions?: string[]; tasks: PlanTask[] };
export type Finding = { severity: string; file: string; line?: number; summary: string; scenario: string };

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,40}$/;

export function open(): DatabaseSync {
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(stateDir(), 'taskflow.db'));
  db.exec(`
    PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 10000; PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS flows (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, contract_version INTEGER NOT NULL DEFAULT 0, preset TEXT,
      coordinator TEXT, coordinator_muted INTEGER NOT NULL DEFAULT 0, announced TEXT, needs_user TEXT, waiting TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
    CREATE TABLE IF NOT EXISTS tasks (
      flow TEXT NOT NULL REFERENCES flows(id), id TEXT NOT NULL, repo TEXT NOT NULL, title TEXT NOT NULL,
      category TEXT NOT NULL, complexity TEXT NOT NULL, actual_complexity TEXT, sensitive INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL, tests TEXT NOT NULL DEFAULT '[]', branch TEXT, worktree TEXT, base_sha TEXT, head_sha TEXT,
      accepted_sha TEXT, reviewed_sha TEXT, merged_sha TEXT, contract_version INTEGER, round INTEGER NOT NULL DEFAULT 0,
      session_id TEXT, tab TEXT, harness TEXT, model TEXT, PRIMARY KEY (flow, id));
    CREATE TABLE IF NOT EXISTS deps (flow TEXT NOT NULL, task TEXT NOT NULL, dep TEXT NOT NULL, PRIMARY KEY (flow, task, dep));
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, flow TEXT NOT NULL, task TEXT, type TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '',
      at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
    CREATE TABLE IF NOT EXISTS findings (
      flow TEXT NOT NULL, task TEXT NOT NULL, round INTEGER NOT NULL, n INTEGER NOT NULL, severity TEXT NOT NULL,
      file TEXT NOT NULL, line INTEGER, summary TEXT NOT NULL, scenario TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open', reason TEXT, PRIMARY KEY (flow, task, round, n));
    CREATE TABLE IF NOT EXISTS sessions (
      flow TEXT NOT NULL, task TEXT NOT NULL, session_id TEXT NOT NULL, harness TEXT, model TEXT, PRIMARY KEY (flow, task, session_id));
    CREATE TABLE IF NOT EXISTS usage (
      flow TEXT NOT NULL, task TEXT NOT NULL, role TEXT NOT NULL, source TEXT NOT NULL, at TEXT NOT NULL, ms INTEGER NOT NULL, model TEXT NOT NULL,
      turns INTEGER NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, cost REAL,
      PRIMARY KEY (flow, task, role, source, at, model));
    CREATE TABLE IF NOT EXISTS locks (name TEXT PRIMARY KEY, pid INTEGER NOT NULL);
  `);
  // Databases from before presets: their flows use the default preset, and their tasks the implementer it names.
  const has = (table: string, col: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === col);
  if (!has('flows', 'preset')) db.exec('ALTER TABLE flows ADD COLUMN preset TEXT');
  // And from before taskflow muted its tabs (quiet.ts).
  for (const col of ['announced', 'needs_user']) if (!has('flows', col)) db.exec(`ALTER TABLE flows ADD COLUMN ${col} TEXT`);
  if (!has('flows', 'coordinator_muted')) db.exec('ALTER TABLE flows ADD COLUMN coordinator_muted INTEGER NOT NULL DEFAULT 0');
  for (const col of ['harness', 'model', 'checked_sha']) if (!has('tasks', col)) db.exec(`ALTER TABLE tasks ADD COLUMN ${col} TEXT`);
  // And from before hooks, when a tab was always one of Rex's. The old columns stay, unused.
  if (!has('flows', 'coordinator')) {
    db.exec('ALTER TABLE flows ADD COLUMN coordinator TEXT');
    if (has('flows', 'coordinator_block')) db.exec('UPDATE flows SET coordinator = coordinator_block');
  }
  if (!has('tasks', 'tab')) {
    db.exec('ALTER TABLE tasks ADD COLUMN tab TEXT');
    if (has('tasks', 'block_id')) db.exec(`UPDATE tasks SET tab = block_id${has('tasks', 'window_id') ? " || coalesce(' ' || window_id, '')" : ''}`);
  }
  // What these flows wait for isn't news: quiet.ts takes it as known.
  if (!has('flows', 'waiting')) db.exec("ALTER TABLE flows ADD COLUMN waiting TEXT; UPDATE flows SET waiting = 'known'");
  // Whether routing chose the model, so that routing balances only its own choices.
  if (!has('tasks', 'routed')) db.exec('ALTER TABLE tasks ADD COLUMN routed INTEGER NOT NULL DEFAULT 0');
  // And from before sessions had a table, when a task had only one.
  db.exec('INSERT OR IGNORE INTO sessions SELECT flow, id, session_id, harness, model FROM tasks WHERE session_id IS NOT NULL');
  return db;
}

export function tx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function event(db: DatabaseSync, flow: string, task: string | null, type: string, detail = ''): void {
  db.prepare('INSERT INTO events (flow, task, type, detail) VALUES (?, ?, ?, ?)').run(flow, task, type, detail);
}

export function tasks(db: DatabaseSync, flow: string): Task[] {
  const f = db.prepare('SELECT contract_version v FROM flows WHERE id = ?').get(flow) as { v: number } | undefined;
  if (!f) throw new Error(`no flow "${flow}"`);
  const rows = db.prepare('SELECT * FROM tasks WHERE flow = ? ORDER BY rowid').all(flow) as unknown as Task[];
  const deps = db.prepare('SELECT task, dep FROM deps WHERE flow = ? ORDER BY rowid').all(flow) as { task: string; dep: string }[];
  const byId = new Map(rows.map((t) => [t.id, t]));
  for (const t of rows) t.deps = deps.filter((d) => d.task === t.id).map((d) => d.dep);
  const usesContract = (t: Task, seen = new Set<string>()): boolean =>
    t.deps.some((d) => {
      if (seen.has(d)) return false;
      seen.add(d);
      const dep = byId.get(d)!;
      return dep.category === 'contract' || usesContract(dep, seen);
    });
  for (const t of rows) {
    t.ready = t.status === 'planned' && t.deps.every((d) => byId.get(d)!.status === 'integrated');
    t.stale = t.category !== 'contract' && t.status !== 'cancelled' && t.contract_version !== null
      && t.contract_version < f.v && usesContract(t);
  }
  return rows;
}

export function task(db: DatabaseSync, ref: string): Task {
  const [flow, id, extra] = ref.split('/');
  if (!flow || !id || extra) throw new Error(`expected FLOW/TASK, got "${ref}"`);
  const t = tasks(db, flow).find((x) => x.id === id);
  if (!t) throw new Error(`no task "${ref}"`);
  return t;
}

/** Moves a task, failing if it is no longer in the state the caller saw. */
export function move(db: DatabaseSync, t: Task, to: Status, detail = '', set: Partial<Task> = {}): void {
  if (!MOVES[t.status].includes(to)) throw new Error(`${t.flow}/${t.id} is ${t.status}; it can't go to ${to}`);
  const cols = Object.keys(set);
  tx(db, () => {
    const r = db
      .prepare(`UPDATE tasks SET status = ?${cols.map((c) => `, ${c} = ?`).join('')} WHERE flow = ? AND id = ? AND status = ?`)
      .run(to, ...(Object.values(set) as (string | number | null)[]), t.flow, t.id, t.status);
    if (r.changes !== 1) throw new Error(`${t.flow}/${t.id} changed while this command ran; look again`);
    event(db, t.flow, t.id, to, detail);
  });
}

const MAX_ITEM = 400;
const MAX_TEXT = 700;

/** Specs are read by a person before anything runs, so text that hides a list or code is refused. */
function readability(t: PlanTask): string[] {
  const errors: string[] = [];
  const prose = (where: string, s: unknown, max: number) => {
    if (typeof s !== 'string' || !s.trim()) { errors.push(`${where} must be non-empty text`); return; }
    if (s.length > max) errors.push(`${where} is ${s.length} characters (max ${max}): split it into separate items or sub-items`);
    if (/\(1\)[\s\S]*\(2\)/.test(s)) errors.push(`${where} has a numbered list inside a sentence: make each point its own item`);
    if (/\{\s*"[^"]+"\s*:/.test(s.replace(/`[^`]*`/g, ''))) errors.push(`${where} has JSON in prose: put it in a section's "code"`);
  };
  const items = (where: string, list: unknown, required = false) => {
    if (list === undefined && !required) return;
    if (!Array.isArray(list)) { errors.push(`${where} must be a list`); return; }
    list.forEach((i, n) => {
      const at = `${where}[${n + 1}]`;
      if (typeof i === 'string') return prose(at, i, MAX_ITEM);
      prose(at, i?.text, MAX_ITEM);
      if (!Array.isArray(i?.items)) errors.push(`${at} must be text, or {text, items}`);
      else i.items.forEach((s: unknown, k: number) => prose(`${at}.items[${k + 1}]`, s, MAX_ITEM));
    });
  };
  prose('goal', t.goal, MAX_TEXT);
  if (!t.scope || typeof t.scope !== 'object') errors.push('scope must be {"in": [...], "out": [...]}');
  else {
    items('scope.in', t.scope.in, true);
    items('scope.out', t.scope.out, true);
    if (Array.isArray(t.scope.in) && !t.scope.in.length) errors.push('scope.in is empty');
  }
  items('done_when', t.done_when, true);
  items('stop_if', t.stop_if);
  items('notes', t.notes);
  if (t.sections !== undefined && !Array.isArray(t.sections)) errors.push('sections must be a list');
  else (t.sections ?? []).forEach((s, n) => {
    const at = `sections[${n + 1}]`;
    if (!s.title) errors.push(`${at} needs a title`);
    if (s.text !== undefined) prose(`${at}.text`, s.text, MAX_TEXT);
    if (s.code !== undefined && (!Array.isArray(s.code) || s.code.some((l) => typeof l !== 'string' || l.includes('\n')))) errors.push(`${at}.code must be a list of lines`);
    items(`${at}.items`, s.items);
  });
  return errors;
}

export function validatePlan(plan: Plan, repos: string[], existing: Task[] = []): void {
  const errors: string[] = [];
  if (!ID.test(plan.flow ?? '')) errors.push(`flow "${plan.flow}" must be a short slug`);
  if (!plan.title) errors.push('the plan needs a title');
  if (!plan.tasks?.length) throw new Error([...errors, 'the plan has no tasks'].join('\n'));
  const graph = new Map<string, string[]>(existing.map((t) => [t.id, t.deps]));
  const seen = new Set<string>();
  for (const t of plan.tasks) {
    const at = `task ${t.id}:`;
    if (!ID.test(t.id ?? '')) errors.push(`${at} the id must be a short slug`);
    if (seen.has(t.id)) errors.push(`${at} duplicate id`);
    seen.add(t.id);
    if (!repos.includes(t.repo)) errors.push(`${at} unknown repo "${t.repo}" (${repos.join(', ')})`);
    if (!t.title) errors.push(`${at} needs title`);
    errors.push(...readability(t).map((e) => `${at} ${e}`));
    if (!Array.isArray(t.done_when) || !t.done_when.length) errors.push(`${at} needs done_when`);
    if (!CATEGORIES.includes(t.category)) errors.push(`${at} unknown category "${t.category}" (${CATEGORIES.join(', ')})`);
    else {
      try {
        if (reviewFor(t.category, t.complexity, !!t.sensitive).modes.includes('split')) errors.push(`${at} ${t.category} + ${t.complexity} must be split`);
      } catch (e) { errors.push(`${at} ${(e as Error).message}`); }
    }
    graph.set(t.id, t.deps ?? []);
  }
  for (const [id, deps] of graph) for (const d of deps) if (!graph.has(d)) errors.push(`task ${id}: unknown dependency "${d}"`);
  const state = new Map<string, 'open' | 'done'>();
  const visit = (id: string, path: string[]): void => {
    if (state.get(id) === 'done') return;
    if (state.get(id) === 'open') { errors.push(`dependency cycle: ${[...path, id].join(' → ')}`); return; }
    state.set(id, 'open');
    for (const d of graph.get(id) ?? []) visit(d, [...path, id]);
    state.set(id, 'done');
  };
  for (const id of graph.keys()) visit(id, []);
  if (errors.length) throw new Error([...new Set(errors)].join('\n'));
}

/** Adds or replaces tasks as drafts. Work that has started can't be rewritten under the implementer. */
export function importPlan(db: DatabaseSync, plan: Plan, repos: string[]): void {
  const exists = db.prepare('SELECT 1 FROM flows WHERE id = ?').get(plan.flow);
  const current = exists ? tasks(db, plan.flow) : [];
  validatePlan(plan, repos, current);
  for (const t of plan.tasks) {
    const old = current.find((c) => c.id === t.id);
    if (old && !['draft', 'planned'].includes(old.status)) throw new Error(`task ${t.id} is ${old.status}; add a new task instead`);
  }
  tx(db, () => {
    db.prepare('INSERT INTO flows (id, title) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET title = excluded.title').run(plan.flow, plan.title);
    for (const t of plan.tasks) {
      db.prepare(`INSERT INTO tasks (flow, id, repo, title, category, complexity, sensitive, status, tests)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?) ON CONFLICT(flow, id) DO UPDATE SET repo = excluded.repo, title = excluded.title,
        category = excluded.category, complexity = excluded.complexity, sensitive = excluded.sensitive, status = 'draft', tests = excluded.tests`)
        .run(plan.flow, t.id, t.repo, t.title, t.category, t.complexity, t.sensitive ? 1 : 0, JSON.stringify(t.tests ?? []));
      db.prepare('DELETE FROM deps WHERE flow = ? AND task = ?').run(plan.flow, t.id);
      for (const d of t.deps ?? []) db.prepare('INSERT INTO deps VALUES (?, ?, ?)').run(plan.flow, t.id, d);
    }
    event(db, plan.flow, null, 'plan_imported', plan.tasks.map((t) => t.id).join(', '));
  });
}

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
};

/** Serializes work on something shared, such as the API's test database. A dead holder's lock is taken over. */
export async function withLock<T>(db: DatabaseSync, name: string, fn: () => Promise<T> | T): Promise<T> {
  let told = false;
  for (;;) {
    const holder = tx(db, () => {
      const l = db.prepare('SELECT pid FROM locks WHERE name = ?').get(name) as { pid: number } | undefined;
      if (l && alive(l.pid)) return l.pid;
      db.prepare('INSERT OR REPLACE INTO locks VALUES (?, ?)').run(name, process.pid);
      return 0;
    });
    if (!holder) break;
    if (!told) console.error(`waiting for lock "${name}" (pid ${holder})`);
    told = true;
    await new Promise((r) => setTimeout(r, 1000));
  }
  try { return await fn(); } finally {
    db.prepare('DELETE FROM locks WHERE name = ? AND pid = ?').run(name, process.pid);
  }
}
