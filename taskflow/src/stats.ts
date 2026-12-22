import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.ts';
import { nameOf } from './routing.ts';
import { tryGit } from './sh.ts';
import type { Task } from './store.ts';
import { bare, collect } from './usage.ts';

export type TaskStats = {
  task: string; category: string; complexity: string; model: string; escalatedTo: string | null;
  /** Times the implementer was sent to work: 1 means nothing came back. */
  attempts: number; firstGate: boolean | null; gateFailures: number;
  turns: number; tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** Minutes the implementer worked, and from start to integration without the time in the human's inbox. */
  workMinutes: number; elapsedMinutes: number;
  /** Dollars at list price; null when unknown. With `costPartial` a run is missing from them, so they are minimums. */
  implementCost: number | null; reviewCost: number | null; totalCost: number | null; costPartial: boolean;
  findings: { confirmed: Record<'high' | 'medium' | 'low', number>; rejected: number }; lines: number | null;
  humanChanges: number; takeovers: number;
};

type Event = { type: string; detail: string; at: string };
type Row = { role: string; model: string; ms: number; turns: number; input: number; output: number; cache_read: number; cache_write: number; cost: number | null };
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const known = (xs: (number | null)[]) => xs.filter((x): x is number => x !== null);
const total = (xs: (number | null)[]): number | null => (known(xs).length ? sum(known(xs)) : null);
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

function changedLines(c: Config, t: Task): number | null {
  const out = t.merged_sha && c.repos[t.repo] ? tryGit(c.repos[t.repo].path, 'show', '--shortstat', '--format=', t.merged_sha) : undefined;
  return out === undefined ? null : sum([...out.matchAll(/(\d+) (?:insertion|deletion)/g)].map((m) => Number(m[1])));
}

/** Every integrated task. A task counts for the model that started it, including what another one spent finishing it. */
export function taskStats(db: DatabaseSync, c: Config, flow?: string): TaskStats[] {
  collect(db, c, flow);
  const all = db.prepare("SELECT * FROM tasks WHERE status = 'integrated' AND category <> 'integration' AND flow = coalesce(?, flow) ORDER BY rowid").all(flow ?? null) as unknown as Task[];
  return all.map((t) => {
    const events = db.prepare('SELECT type, detail, at FROM events WHERE flow = ? AND task = ? ORDER BY id').all(t.flow, t.id) as Event[];
    const usage = db.prepare('SELECT * FROM usage WHERE flow = ? AND task = ? ORDER BY at').all(t.flow, t.id) as Row[];
    const sessions = db.prepare('SELECT harness, model FROM sessions WHERE flow = ? AND task = ? ORDER BY rowid').all(t.flow, t.id) as { harness: string | null; model: string | null }[];
    const mine = usage.filter((u) => u.role === 'implementer');
    const others = usage.filter((u) => u.role !== 'implementer');
    const count = (type: string) => events.filter((e) => e.type === type).length;
    const gates = events.filter((e) => ['gate_passed', 'gate_failed'].includes(e.type));
    const found = db.prepare('SELECT severity, status FROM findings WHERE flow = ? AND task = ?').all(t.flow, t.id) as { severity: string; status: string }[];
    const confirmed = (s: string) => found.filter((f) => f.severity === s && f.status === 'confirmed').length;
    // An alias such as "opus" names different models over time; the log says which one it was.
    const label = (s?: { harness: string | null; model: string | null }) => nameOf(c, s?.harness ?? null, s?.model ?? null) ? bare(s!.model!) : null;
    const first = label(sessions[0]) ?? (mine[0] ? bare(mine[0].model) : sessions[0]?.model ? bare(sessions[0].model) : 'unknown');
    const last = sessions.length > 1 ? label(sessions.at(-1)) ?? bare(sessions.at(-1)!.model ?? 'unknown') : first;

    const begin = events.findIndex((e) => e.type === 'running');
    const end = events.findIndex((e) => e.type === 'integrated');
    let waited = 0;
    let inbox: number | null = null;
    // Only a status ends the time in the inbox; other events, such as opening the diff, happen during it.
    const statuses = ['running', 'ai_review', 'triage', 'cancelled'];
    for (const e of events) {
      if (e.type === 'inbox') inbox = Date.parse(e.at);
      else if (inbox !== null && statuses.includes(e.type)) { waited += Date.parse(e.at) - inbox; inbox = null; }
    }
    const implementCost = total(mine.map((u) => u.cost));
    // Tasks reviewed before this was recorded have no complete cost, and must not look cheap.
    const reviewCost = others.some((u) => u.role === 'reviewer') ? total(others.map((u) => u.cost)) : null;
    return {
      task: `${t.flow}/${t.id}`, category: t.category, complexity: t.complexity, model: first, escalatedTo: last === first ? null : last,
      attempts: 1 + events.filter((e) => e.type === 'running' && e.detail.startsWith('feedback ')).length,
      firstGate: gates.length ? gates[0].type === 'gate_passed' : null, gateFailures: count('gate_failed'),
      turns: sum(mine.map((u) => u.turns)),
      tokens: { input: sum(mine.map((u) => u.input)), output: sum(mine.map((u) => u.output)), cacheRead: sum(mine.map((u) => u.cache_read)), cacheWrite: sum(mine.map((u) => u.cache_write)) },
      workMinutes: sum(mine.map((u) => u.ms)) / 60_000,
      elapsedMinutes: begin < 0 || end < 0 ? 0 : (Date.parse(events[end].at) - Date.parse(events[begin].at) - waited) / 60_000,
      implementCost, reviewCost, totalCost: implementCost === null || reviewCost === null ? null : implementCost + reviewCost, costPartial: usage.some((u) => u.cost === null),
      findings: { confirmed: { high: confirmed('high'), medium: confirmed('medium'), low: confirmed('low') }, rejected: found.filter((f) => f.status === 'rejected').length },
      lines: changedLines(c, t), humanChanges: count('human_changes'), takeovers: count('takeover'),
    };
  });
}

export const GROUPS = ['model', 'complexity', 'category', 'task'] as const;
export type Group = (typeof GROUPS)[number];

export function table(all: TaskStats[], by: Group): string {
  if (!all.length) return 'no integrated tasks yet';
  const key = (s: TaskStats) => (by === 'task' ? s.task : by === 'model' ? '' : s[by]);
  const groups = new Map<string, TaskStats[]>();
  for (const s of all) {
    const k = `${key(s)}\t${s.model}`;
    groups.set(k, [...(groups.get(k) ?? []), s]);
  }
  /** The mean over the tasks where it is known; how many those are, when it isn't all of them. */
  const mean = (ss: TaskStats[], f: (s: TaskStats) => number | null) => {
    const xs = known(ss.map(f));
    return xs.length ? { value: sum(xs) / xs.length, note: xs.length < ss.length ? ` (${xs.length})` : '' } : null;
  };
  const dollars = (ss: TaskStats[], f: (s: TaskStats) => number | null) => {
    const m = mean(ss, f);
    return m ? `${usd(m.value)}${ss.some((s) => f(s) !== null && s.costPartial) ? '+' : ''}${m.note}` : '-';
  };
  const show = (m: { value: number; note: string } | null, fmt: (n: number) => string) => (m ? fmt(m.value) + m.note : '-');
  const usd = (n: number) => `$${n.toFixed(2)}`;
  const one = (n: number) => n.toFixed(1);
  const kilo = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : `${(n / 1e3).toFixed(1)}K`);
  const rows = [...groups].map(([k, ss]) => {
    const cost = mean(ss, (s) => s.totalCost) ?? mean(ss, (s) => s.implementCost);
    const confirmed = sum(ss.flatMap((s) => Object.values(s.findings.confirmed)));
    const judged = confirmed + sum(ss.map((s) => s.findings.rejected));
    const sized = ss.filter((s) => s.lines);
    const perLines = sized.length ? 100 * sum(sized.flatMap((s) => Object.values(s.findings.confirmed))) / sum(sized.map((s) => s.lines!)) : null;
    const sev = (['high', 'medium', 'low'] as const).map((l) => sum(ss.map((s) => s.findings.confirmed[l]))).join('/');
    const gated = ss.filter((s) => s.firstGate !== null);
    return { group: k.split('\t')[0], cost: cost?.value ?? Infinity, cells: [
      ...(by === 'model' ? [] : [k.split('\t')[0]]), ss[0].model, String(ss.length),
      dollars(ss, (s) => s.totalCost), dollars(ss, (s) => s.implementCost), dollars(ss, (s) => s.reviewCost),
      one(median(ss.map((s) => s.elapsedMinutes))), one(median(ss.map((s) => s.workMinutes))),
      show(mean(ss, (s) => s.attempts), one), show(mean(ss, (s) => s.turns), (n) => n.toFixed(0)),
      show(mean(ss, (s) => s.tokens.input + s.tokens.cacheWrite || null), kilo),
      show(mean(ss, (s) => s.tokens.cacheRead || null), kilo),
      show(mean(ss, (s) => s.tokens.output || null), kilo),
      gated.length ? `${Math.round(100 * gated.filter((s) => s.firstGate).length / gated.length)}%` : '-',
      sev, judged ? `${Math.round(100 * confirmed / judged)}%` : '-', perLines === null ? '-' : perLines.toFixed(2),
      `${sum(ss.map((s) => s.humanChanges))}/${sum(ss.map((s) => s.takeovers))}/${ss.filter((s) => s.escalatedTo).length}`,
    ] };
  }).sort((a, b) => (by === 'task' ? 0 : a.group.localeCompare(b.group)) || a.cost - b.cost);
  const head = [...(by === 'model' ? [] : [by]), 'model', 'tasks', 'total $', 'impl $', 'review $', 'elapsed', 'work', 'tries', 'turns', 'in', 'cached', 'out', 'gate 1st', 'found h/m/l', 'real', '/100 lines', 'sent/took/esc'];
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r.cells[i].length)));
  const text = by === 'model' ? 1 : 2;
  const line = (cells: string[]) => cells.map((x, i) => (i < text ? x.padEnd(widths[i]) : x.padStart(widths[i]))).join('  ').trimEnd();
  return [line(head), ...rows.map((r) => line(r.cells)), '',
    'Averages per integrated task, cheapest first. (n): known for only n of the tasks. +: at least, a run was cut short. Dollars are list prices, not what a subscription bills.',
    'elapsed: median minutes from start to integration, without the time in your inbox. work: median minutes the implementer worked. tries: 1 = never sent back.',
    'found: confirmed findings, high/medium/low. real: share of judged findings that were confirmed, which says as much about the reviewer.',
    'sent/took/esc: times you asked for changes, times you took over, tasks finished by another model.'].join('\n');
}
