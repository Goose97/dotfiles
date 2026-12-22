import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.ts';
import { type Call, type Harness, harness, HARNESSES, type Tokens } from './harness/index.ts';

/**
 * What the models spent. Implementers' numbers come from the session logs their harness writes, copied into the
 * database because Claude Code deletes old logs. The reviewer and checker run without a kept session, so `askModel`
 * records those as they finish.
 */
export type Usage = {
  /** When the prompt was given, and how long until the model's last message: tools included, waiting for a prompt not. */
  at: string; ms: number;
  model: string; turns: number;
  input: number; output: number; cacheRead: number; cacheWrite: number;
  /** Dollars at list price; null when the price or part of the tokens isn't known. */
  cost: number | null;
};
/** Dollars per million tokens. `over` replaces them for a call whose prompt is longer than its `tokens`. */
type Rates = { input: number; output: number; cacheRead: number; cacheWrite?: number; cacheWrite1h?: number };
export type Price = Rates & { over?: Rates & { tokens: number } };

/** "antigravity/gemini-helium" and "gemini-helium" are the same model at the same price. */
export const bare = (model: string) => model.replace(/^.*\//, '').replace(/:.*$/, '').replace(/-\d{8}$/, '');

export function costOf(c: Config, model: string, t: Tokens): number | null {
  const p = c.prices?.[bare(model)];
  if (!p) return null;
  const r = p.over && t.input + t.cacheRead + t.write5m + t.write1h > p.over.tokens ? p.over : p;
  return (t.input * r.input + t.output * r.output + t.cacheRead * r.cacheRead
    + t.write5m * (r.cacheWrite ?? r.input) + t.write1h * (r.cacheWrite1h ?? r.cacheWrite ?? r.input)) / 1e6;
}

/** One entry for each prompt and model in a session log. */
export function parseLog(c: Config, from: Harness, text: string): Usage[] {
  const runs: { at: string; calls: Map<string, Call> }[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let e: any;
    try { e = JSON.parse(line); } catch { continue; } // the last line of a session still being written
    const l = harness(from).logLine(e);
    if (!l) continue;
    if ('prompt' in l) runs.push({ at: l.prompt, calls: new Map() });
    else {
      if (!runs.length) runs.push({ at: l.call.at, calls: new Map() });
      runs.at(-1)!.calls.set(l.id, l.call);
    }
  }
  return runs.flatMap((r) => {
    const calls = [...r.calls.values()];
    return [...new Set(calls.map((x) => x.model))].map((model) => {
      const mine = calls.filter((x) => x.model === model);
      const sum = (f: (x: Call) => number) => mine.reduce((n, x) => n + f(x), 0);
      const complete = mine.at(-1)!.known;
      const costs = mine.map((x) => costOf(c, model, x));
      return { at: r.at, ms: Math.max(0, Date.parse(mine.at(-1)!.at) - Date.parse(r.at)), model, turns: mine.length,
        input: sum((x) => x.input), output: sum((x) => x.output), cacheRead: sum((x) => x.cacheRead), cacheWrite: sum((x) => x.write5m + x.write1h),
        cost: !complete || costs.includes(null) ? null : costs.reduce<number>((n, x) => n + x!, 0) };
    });
  });
}

export type Role = 'implementer' | 'reviewer' | 'checker';
export function record(db: DatabaseSync, flow: string, task: string, role: Role, source: string, u: Usage): void {
  db.prepare(`INSERT OR REPLACE INTO usage (flow, task, role, source, at, ms, model, turns, input, output, cache_read, cache_write, cost)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(flow, task, role, source, u.at, u.ms, u.model, u.turns, u.input, u.output, u.cacheRead, u.cacheWrite, u.cost);
}

/** Copies what implementers have spent so far from their logs. Safe to repeat: a run replaces its earlier copy. */
export function collect(db: DatabaseSync, c: Config, flow?: string, task?: string): void {
  const all = db.prepare('SELECT flow, task, session_id, harness FROM sessions WHERE flow = coalesce(?, flow) AND task = coalesce(?, task)')
    .all(flow ?? null, task ?? null) as { flow: string; task: string; session_id: string; harness: Harness | null }[];
  for (const s of all) {
    // Tasks from before presets don't say which harness ran them; the log's place does.
    const from = s.harness ?? HARNESSES.find((h) => harness(h).logs(s.session_id).length);
    if (!from) continue;
    for (const file of harness(from).logs(s.session_id)) {
      const source = file.replace(/^.*\//, '');
      // A subagent works while the main session does, so its time is already counted there.
      const nested = file.includes('/subagents/');
      for (const u of parseLog(c, from, readFileSync(file, 'utf8'))) record(db, s.flow, s.task, 'implementer', source, nested ? { ...u, ms: 0 } : u);
    }
  }
}
