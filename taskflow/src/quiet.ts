import type { DatabaseSync } from 'node:sqlite';
import { act, emit } from './hooks.ts';
import { event, tasks } from './store.ts';

/**
 * Knows when a flow waits on the user, so that hooks can stay quiet the rest of the time. Most of a flow's turn ends
 * need no one: an implementer handing work to the coordinator, the coordinator parking on `wait`.
 */

type Flow = { id: string; coordinator: string | null; coordinator_muted: number; announced: string | null; needs_user: string | null; waiting: string | null };
const FLOW = 'SELECT id, coordinator, coordinator_muted, announced, needs_user, waiting FROM flows';
const flowRow = (db: DatabaseSync, flow: string) => db.prepare(`${FLOW} WHERE id = ?`).get(flow) as Flow | undefined;

/** Remembers which pane coordinates a flow: the one a coordinator-only command was run from. */
export function coordinatorIsHere(db: DatabaseSync, flow: string): void {
  const here = act('coordinator.here');
  const f = flowRow(db, flow);
  if (!here || !f || f.coordinator === here) return;
  if (f.coordinator && f.coordinator_muted) emit('coordinator.moved', { flow, from: f.coordinator, to: here });
  db.prepare('UPDATE flows SET coordinator = ?, coordinator_muted = 0 WHERE id = ?').run(here, flow);
}

export type Need = { key: string; text: string };
export const FINISHED = 'finished';

/** What the flow is waiting on the user for. A key names one occasion, so the same task coming back counts again. */
export function needs(db: DatabaseSync, flow: string): Need[] {
  const all = tasks(db, flow);
  const out: Need[] = [];
  const drafts = all.filter((t) => t.status === 'draft');
  if (drafts.length) out.push({ key: `plan:${drafts.map((t) => t.id).join(',')}`, text: 'approve the plan' });
  for (const t of all) {
    if (t.status === 'inbox') out.push({ key: `review:${t.id}:${t.head_sha}`, text: `review ${t.id}` });
    if (t.status === 'triage') {
      const escalated = db.prepare("SELECT n FROM findings WHERE flow = ? AND task = ? AND round = ? AND status = 'escalated' ORDER BY n").all(flow, t.id, t.round) as { n: number }[];
      for (const f of escalated) out.push({ key: `finding:${t.id}:${t.round}:${f.n}`, text: `decide finding #${f.n} on ${t.id}` });
    }
    if (t.category === 'integration' && t.ready) out.push({ key: `verify:${t.id}`, text: `check feat/${flow} and verify ${t.id}` });
  }
  const ask = flowRow(db, flow)?.needs_user;
  if (ask) out.push({ key: `ask:${ask}`, text: ask });
  if (!out.length && all.length && all.every((t) => ['integrated', 'cancelled'].includes(t.status))) out.push({ key: FINISHED, text: 'the flow is finished' });
  return out;
}
/** The coordinator says it is stopping for the user, for something no task's state shows. */
export function needsUser(db: DatabaseSync, flow: string, text: string): string {
  const line = text.replace(/\s*\n\s*/g, ' ').trim();
  tasks(db, flow); // the flow exists
  db.prepare('UPDATE flows SET needs_user = ? WHERE id = ?').run(line, flow);
  event(db, flow, null, 'needs_user', line);
  return `${flow}: waiting on the user: ${line}`;
}

/** The coordinator acted on the user's answer, so what it asked for with needs-user is settled. */
export function answered(db: DatabaseSync): void {
  const here = act('coordinator.here');
  if (here) db.prepare('UPDATE flows SET needs_user = NULL WHERE coordinator = ? AND needs_user IS NOT NULL').run(here);
}

/**
 * Tells the hooks what each flow needs now: anything new that waits on the user, and whether the coordinator's next turn
 * end is news to them. It is quiet unless something waits that they have not been told about. Runs after every
 * command, whoever ran it, and only emits on a change.
 *
 * `turnOver` names a flow whose coordinator starts a new turn now, because its `wait` returned: the turn before
 * ended with everything that waits today, so the user was notified of it then. Without this the tab would stay
 * unmuted, and notify at every turn end, for as long as anything sat in the review inbox.
 */
export function sync(db: DatabaseSync, turnOver?: string): void {
  const here = act('coordinator.here');
  for (const f of db.prepare(FLOW).all() as Flow[]) {
    const now = needs(db, f.id);
    const keys = now.map((n) => n.key);
    const waiting = JSON.stringify(keys);
    // Another command may be doing the same: whoever changes the row tells the hooks.
    if (waiting !== (f.waiting ?? '[]') && db.prepare('UPDATE flows SET waiting = ? WHERE id = ? AND waiting IS ?').run(waiting, f.id, f.waiting).changes && f.waiting !== 'known') {
      const seen: string[] = JSON.parse(f.waiting ?? '[]');
      const fresh = now.filter((n) => !seen.includes(n.key));
      if (fresh.some((n) => n.key === FINISHED)) emit('flow.finished', { flow: f.id });
      else if (fresh.length) emit('user.needed', { flow: f.id, needs: fresh.map((n) => n.text) });
    }

    if (!f.coordinator) continue;
    const before: string[] = JSON.parse(f.announced ?? '[]');
    const told = f.id === turnOver && f.coordinator === here ? keys : before.filter((k) => keys.includes(k));
    const muted = keys.every((k) => told.includes(k)) ? 1 : 0;
    if (muted !== f.coordinator_muted) emit('coordinator.quiet', { flow: f.id, coordinator: f.coordinator, quiet: !!muted });
    if (muted !== f.coordinator_muted || JSON.stringify(told) !== JSON.stringify(before)) {
      db.prepare('UPDATE flows SET coordinator_muted = ?, announced = ? WHERE id = ?').run(muted, JSON.stringify(told), f.id);
    }
  }
}
