import { spawnSync } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.ts';
import { run } from './sh.ts';
import { event, tasks } from './store.ts';

/**
 * Rex notifies whenever an agent's turn ends, and most of a flow's turn ends need no one: an implementer handing
 * work to the coordinator, the coordinator parking on `wait`. So taskflow mutes the tabs it runs in and unmutes one
 * only while its next turn end is news for the user. A muted tab is silent for everything, prompts included.
 *
 * Muting is an action of the Rex app, not of the server: it needs the app connected, with Remote Control on in its
 * settings. When it can't be done the tabs just keep notifying, so a failure is a warning and never an error.
 */

let apps: string[] | undefined;
function clients(): string[] {
  if (apps) return apps;
  const list = JSON.parse(run('rex', ['client', 'ls', '--json'])).clients as { client_id: string; info?: { kind?: string }; connection_state?: string }[];
  return (apps = list.filter((x) => x.info?.kind === 'app' && x.connection_state === 'connected').map((x) => x.client_id));
}

let warned = false;
export function muteTab(c: Config, window: string | null | undefined, muted: boolean): void {
  if (c.quietTabs === false || !window) return;
  try {
    for (const id of clients()) run('rex', ['-C', id, 'do', 'client.tab.mute', `window_id=${window}`, `muted=${muted}`]);
  } catch (e) {
    if (!warned) console.error(`taskflow: couldn't ${muted ? 'mute' : 'unmute'} a Rex tab, so it notifies as before: ${(e as Error).message}`);
    warned = true;
  }
}

function windowOf(block: string): string | null {
  const r = spawnSync('rex', ['block', 'inspect', block, '--json'], { encoding: 'utf8' });
  try { return r.status === 0 ? (JSON.parse(r.stdout).block.window_id as string) : null; } catch { return null; }
}

type Flow = { id: string; coordinator_block: string | null; coordinator_muted: number; announced: string | null; needs_user: string | null };
const flowRow = (db: DatabaseSync, flow: string) => db.prepare('SELECT id, coordinator_block, coordinator_muted, announced, needs_user FROM flows WHERE id = ?').get(flow) as Flow | undefined;

/** Remembers which pane coordinates a flow: the one a coordinator-only command was run from. */
export function coordinatorIsHere(db: DatabaseSync, c: Config, flow: string): void {
  const here = process.env.REX_BLOCK;
  const f = flowRow(db, flow);
  if (!here || !f || f.coordinator_block === here) return;
  // The flow moved to another tab, say after a restart: the old one must not stay silent.
  if (f.coordinator_block && f.coordinator_muted) muteTab(c, windowOf(f.coordinator_block), false);
  db.prepare('UPDATE flows SET coordinator_block = ?, coordinator_muted = 0 WHERE id = ?').run(here, flow);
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
  const here = process.env.REX_BLOCK;
  if (here) db.prepare('UPDATE flows SET needs_user = NULL WHERE coordinator_block = ? AND needs_user IS NOT NULL').run(here);
}

/**
 * Sets each coordinator's tab to what its flow needs now: unmuted while something waits on the user that they have
 * not been told about, muted otherwise. Runs after every command, whoever ran it, and only calls Rex on a change.
 *
 * `turnOver` names a flow whose coordinator starts a new turn now, because its `wait` returned: the turn before
 * ended with everything that waits today, so the user was notified of it then. Without this the tab would stay
 * unmuted, and notify at every turn end, for as long as anything sat in the review inbox.
 */
export function sync(db: DatabaseSync, c: Config, turnOver?: string): void {
  if (c.quietTabs === false) return;
  const flows = db.prepare('SELECT id, coordinator_block, coordinator_muted, announced, needs_user FROM flows WHERE coordinator_block IS NOT NULL').all() as Flow[];
  for (const f of flows) {
    const keys = needs(db, f.id).map((n) => n.key);
    const before: string[] = JSON.parse(f.announced ?? '[]');
    const told = f.id === turnOver && f.coordinator_block === process.env.REX_BLOCK ? keys : before.filter((k) => keys.includes(k));
    const muted = keys.every((k) => told.includes(k)) ? 1 : 0;
    if (muted !== f.coordinator_muted) muteTab(c, windowOf(f.coordinator_block!), !!muted);
    if (muted !== f.coordinator_muted || JSON.stringify(told) !== JSON.stringify(before)) {
      db.prepare('UPDATE flows SET coordinator_muted = ?, announced = ? WHERE id = ?').run(muted, JSON.stringify(told), f.id);
    }
  }
}
