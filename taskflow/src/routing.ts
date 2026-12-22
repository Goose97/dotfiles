import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.ts';
import type { Harness } from './harness/index.ts';
import type { Level } from './matrix.ts';
import type { Task } from './store.ts';

/** Which row of `routing.tiers` a task takes: its planned complexity, or `high` where a mistake is expensive. */
export const tierOf = (c: Config, t: { category: string; complexity: Level; sensitive: number | boolean }): Level =>
  t.sensitive || c.routing!.alwaysHigh.includes(t.category) ? 'high' : t.complexity;

export const nameOf = (c: Config, harness: string | null, model: string | null) =>
  Object.entries(c.models ?? {}).find(([, m]) => m.harness === harness && m.model === model)?.[0];

export function modelNamed(c: Config, name: string): { harness: Harness; model: string } {
  const m = c.models?.[name];
  if (!m) throw new Error(`unknown model "${name}" (${Object.keys(c.models ?? {}).join(', ')})`);
  return m;
}

/**
 * Picks a tier's model for each task: the one that has had the fewest tasks of this category in this tier, then the
 * fewest in this tier. Only routed tasks count, not those from before routing or given a model by name. So the models of a tier get the same kinds of tasks, and `stats` can compare them.
 */
export function route(db: DatabaseSync, c: Config, t: Task): { harness: Harness; model: string } {
  const tier = tierOf(c, t);
  const past = db.prepare('SELECT category, complexity, sensitive, harness, model FROM tasks t WHERE routed = 1 AND status <> ? AND NOT (flow = ? AND id = ?)')
    .all('cancelled', t.flow, t.id) as Pick<Task, 'category' | 'complexity' | 'sensitive' | 'harness' | 'model'>[];
  const same = past.filter((p) => tierOf(c, p) === tier);
  const count = (name: string, rows: typeof past) => rows.filter((p) => nameOf(c, p.harness, p.model) === name).length;
  const [best] = c.routing!.tiers[tier]
    .map((name, i) => ({ name, i, here: count(name, same.filter((p) => p.category === t.category)), all: count(name, same) }))
    .sort((a, b) => a.here - b.here || a.all - b.all || a.i - b.i);
  return modelNamed(c, best.name);
}
