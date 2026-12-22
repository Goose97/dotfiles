import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Config, Harness } from './config.ts';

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
type Tokens = { input: number; output: number; cacheRead: number; write5m: number; write1h: number };

/** "antigravity/gemini-helium" and "gemini-helium" are the same model at the same price. */
export const bare = (model: string) => model.replace(/^.*\//, '').replace(/:.*$/, '').replace(/-\d{8}$/, '');

export function costOf(c: Config, model: string, t: Tokens): number | null {
  const p = c.prices?.[bare(model)];
  if (!p) return null;
  const r = p.over && t.input + t.cacheRead + t.write5m + t.write1h > p.over.tokens ? p.over : p;
  return (t.input * r.input + t.output * r.output + t.cacheRead * r.cacheRead
    + t.write5m * (r.cacheWrite ?? r.input) + t.write1h * (r.cacheWrite1h ?? r.cacheWrite ?? r.input)) / 1e6;
}

type Call = Tokens & { at: string; model: string; known: boolean };
type Line = { prompt: string } | { id: string; call: Call };

function claudeLine(e: any): Line | null {
  if (e.type === 'user' && !e.isMeta && !e.isSidechain) {
    const parts = e.message?.content;
    return Array.isArray(parts) && parts.some((p) => p.type === 'tool_result') ? null : { prompt: e.timestamp };
  }
  const u = e.message?.usage;
  if (e.type !== 'assistant' || !u || e.message.model === '<synthetic>') return null;
  const write1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  // One message is logged once per content block, each time with the usage of the whole message.
  return { id: e.message.id, call: { at: e.timestamp, model: e.message.model, known: true, input: u.input_tokens ?? 0, output: u.output_tokens ?? 0,
    cacheRead: u.cache_read_input_tokens ?? 0, write1h, write5m: (u.cache_creation_input_tokens ?? 0) - write1h } };
}

function piLine(e: any): Line | null {
  if (e.type !== 'message') return null;
  const m = e.message;
  if (m?.role === 'user') return { prompt: e.timestamp };
  if (m?.role !== 'assistant' || !m.usage) return null;
  // The Antigravity bridge puts the tokens of a whole run on the message that ends it. What it says before that is a
  // partial count, so a run that was cut short has none we can use.
  const known = m.provider !== 'antigravity' || (m.stopReason === 'stop' && m.usage.input + m.usage.output > 0);
  const u = known ? m.usage : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  return { id: e.id, call: { at: e.timestamp, model: m.model, known, input: u.input, output: u.output, cacheRead: u.cacheRead, write5m: u.cacheWrite, write1h: 0 } };
}

/** One entry for each prompt and model in a session log. */
export function parseLog(c: Config, harness: Harness, text: string): Usage[] {
  const runs: { at: string; calls: Map<string, Call> }[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let e: any;
    try { e = JSON.parse(line); } catch { continue; } // the last line of a session still being written
    const l = harness === 'claude' ? claudeLine(e) : piLine(e);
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

const logRoot = (h: Harness) => process.env[h === 'claude' ? 'TASKFLOW_CLAUDE_LOGS' : 'TASKFLOW_PI_LOGS'] ?? join(homedir(), h === 'claude' ? '.claude/projects' : '.pi/agent/sessions');
const jsonl = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => join(dir, f)) : []);
const folders = (dir: string) => readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);

/** A session's logs, with those of its subagents. Harnesses name the folder after the worktree, each its own way, so look in all. */
function logsOf(harness: Harness, session: string): string[] {
  const root = logRoot(harness);
  if (!existsSync(root)) return [];
  return folders(root).flatMap((d) => harness === 'claude'
    ? [join(root, d, `${session}.jsonl`), ...jsonl(join(root, d, session, 'subagents'))].filter(existsSync)
    : jsonl(join(root, d)).filter((f) => f.includes(session)));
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
    const harness = s.harness ?? (['claude', 'pi'] as const).find((h) => logsOf(h, s.session_id).length);
    if (!harness) continue;
    for (const file of logsOf(harness, s.session_id)) {
      const source = file.replace(/^.*\//, '');
      // A subagent works while the main session does, so its time is already counted there.
      const nested = file.includes('/subagents/');
      for (const u of parseLog(c, harness, readFileSync(file, 'utf8'))) record(db, s.flow, s.task, 'implementer', source, nested ? { ...u, ms: 0 } : u);
    }
  }
}

/** What a headless Claude Code run says about itself, and its answer. Output that isn't such a result is the answer. */
export function claudeResult(c: Config, model: string, at: string, ms: number, out: string): { text: string; usage: Usage | null } {
  let r: any;
  try { r = JSON.parse(out); } catch { return { text: out, usage: null }; }
  if (r?.type !== 'result') return { text: out, usage: null };
  const u = r.usage ?? {};
  const t = { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0 };
  return { text: r.result ?? '', usage: { at, ms, model: bare(Object.keys(r.modelUsage ?? {})[0] ?? model), turns: r.num_turns ?? 0, ...t, cacheWrite: u.cache_creation_input_tokens ?? 0, cost: r.total_cost_usd ?? null } };
}
