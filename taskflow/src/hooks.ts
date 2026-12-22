import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.ts';
import { rexKit } from './kits/rex.ts';
import { type Task, task } from './store.ts';

/**
 * Where taskflow meets the setup it runs in. The core decides what happens to a task; hooks decide where agents run
 * and who hears about it. There are two kinds:
 *
 * - An action is a job the core depends on. It has one handler, which returns its result at once (no promises). When
 *   it throws, the step that needed it fails.
 * - An event tells what happened. It has any number of handlers, which may be async. They run once the state is saved,
 *   in the process that ran the command. When one throws, that is a warning: the step already happened.
 *
 * Handlers get copies, so they can't change a task. A kit is a named bundle of handlers.
 */

/** Names a tab or pane. Only the kit that made it can read it; the core stores it and hands it back. */
export type Handle = string;

export type Actions = {
  /** The pane this command runs in, or null when it isn't in one. */
  'coordinator.here': () => Handle | null;
  /** Runs an implementer where the human can see it. `forUser`: they asked for it, so it isn't background work. */
  'implementer.open': (x: { task: Task; label: string; cwd: string; argv: string[]; forUser: boolean }) => Handle;
  /** Types a message into a running implementer, and submits it. */
  'implementer.send': (x: { task: Task; tab: Handle; text: string }) => void;
  'implementer.alive': (x: { tab: Handle }) => boolean;
  /** Closes the implementer and whatever else is open in its tab. It may be closed already. */
  'implementer.close': (x: { task: Task; tab: Handle; coordinator: Handle | null }) => void;
  /** Shows the human the diff `range` next to the implementer. `current` is the pane that already does, if it is open. */
  'review.open': (x: { task: Task; label: string; tab: Handle; range: string; current: Handle | null }) => Opened;
  /** Runs review-map, whose command line is `argv`, for the same tab. */
  'map.open': (x: { task: Task; label: string; tab: Handle; argv: string[]; current: Handle | null }) => Opened;
  /** For panes from review.open and map.open. */
  'review.alive': (x: { pane: Handle }) => boolean;
  'review.close': (x: { pane: Handle }) => void;
};
/** `where` tells the human how to find it. */
export type Opened = { pane: Handle; where: string };

type OfTask = { task: Task; detail: string };
export type Events = {
  'flow.created': { flow: string; coordinator: Handle | null };
  'flow.finished': { flow: string };
  'plan.approved': { flow: string; detail: string };
  /** Something new waits on the user: a plan, a review, a finding, or what the coordinator asked. */
  'user.needed': { flow: string; needs: string[] };
  /** Whether the coordinator's next turn end is news for the user (quiet: false) or not. */
  'coordinator.quiet': { flow: string; coordinator: Handle; quiet: boolean };
  /** Another pane coordinates the flow now. */
  'coordinator.moved': { flow: string; from: Handle; to: Handle };
  'task.started': OfTask;
  'task.blocked': OfTask;
  'task.reported': OfTask;
  /** The gate ran. `detail` is the check that failed, or empty. */
  'task.gated': OfTask;
  'task.submitted': OfTask;
  'task.sentBack': OfTask;
  'task.takenOver': OfTask;
  'task.accepted': OfTask;
  /** The adversarial review is in. */
  'task.reviewed': OfTask;
  'task.integrated': OfTask;
  'task.cancelled': OfTask;
};

type Handler<E> = (e: E) => void | Promise<void>;
export type Kit = {
  name?: string;
  actions?: Partial<Actions>;
  on?: { [K in keyof Events]?: Handler<Events[K]> };
};
/** What a hooks file returns: kits, where a later one's action replaces an earlier one's, then handlers of its own. */
export type Hooks = Kit & { use?: Kit[] };

const ACTIONS: Record<keyof Actions, true> = {
  'coordinator.here': true, 'implementer.open': true, 'implementer.send': true, 'implementer.alive': true, 'implementer.close': true,
  'review.open': true, 'map.open': true, 'review.alive': true, 'review.close': true,
};
const EVENTS: Record<keyof Events, true> = {
  'flow.created': true, 'flow.finished': true, 'plan.approved': true, 'user.needed': true, 'coordinator.quiet': true, 'coordinator.moved': true,
  'task.started': true, 'task.blocked': true, 'task.reported': true, 'task.gated': true, 'task.submitted': true, 'task.sentBack': true,
  'task.takenOver': true, 'task.accepted': true, 'task.reviewed': true, 'task.integrated': true, 'task.cancelled': true,
};

/** Runs a shell command from a hook: sh`say ${text}`. Values are quoted. It throws when the command fails. */
function sh(parts: TemplateStringsArray, ...values: unknown[]): string {
  const command = parts.reduce((s, p, i) => `${s}'${String(values[i - 1]).replaceAll("'", `'\\''`)}'${p}`);
  const r = spawnSync('bash', ['-c', command], { encoding: 'utf8' });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${command} failed (${r.status}): ${r.stderr.trim().slice(-500)}`);
  return r.stdout.trim();
}

/** What a hooks file gets: `export default (tf) => ({ use: [tf.kits.rex()], on: { ... } })`. */
export const api = (config: Config) => ({ config, kits: { rex: rexKit }, sh });
export type Api = ReturnType<typeof api>;

let actions: Partial<Actions> = {};
let listeners: { from: string; on: NonNullable<Kit['on']> }[] = [];
let queue: { name: keyof Events; data: any }[] = [];

function install(hooks: Hooks): void {
  const { use = [], ...own } = hooks;
  actions = {};
  listeners = [];
  for (const kit of [...use, own]) {
    const from = kit === own ? 'hooks' : `kit ${kit.name ?? '(unnamed)'}`;
    for (const [known, given, what] of [[ACTIONS, kit.actions, 'action'], [EVENTS, kit.on, 'event']] as const) {
      for (const [name, f] of Object.entries(given ?? {})) {
        if (!Object.hasOwn(known, name)) throw new Error(`${from}: unknown ${what} "${name}" (${Object.keys(known).join(', ')})`);
        if (typeof f !== 'function') throw new Error(`${from}: ${what} "${name}" must be a function`);
      }
    }
    Object.assign(actions, kit.actions);
    if (kit.on) listeners.push({ from, on: kit.on });
  }
  const missing = Object.keys(ACTIONS).filter((a) => !(a in actions));
  if (missing.length) throw new Error(`hooks: nothing handles ${missing.join(', ')}; use a kit, such as tf.kits.rex()`);
}

/** Loads the config's hooks file. Without one, taskflow runs in Rex as the kit does by default. */
export async function loadHooks(c: Config): Promise<void> {
  if (!c.hooks) return install({ use: [rexKit()] });
  if (!existsSync(c.hooks)) throw new Error(`config: no hooks file at ${c.hooks}`);
  const make = (await import(pathToFileURL(c.hooks).href)).default;
  if (typeof make !== 'function') throw new Error(`${c.hooks} must export a default function: export default (tf) => ({ use: [tf.kits.rex()] })`);
  const hooks = await make(api(c));
  if (!hooks || typeof hooks !== 'object') throw new Error(`${c.hooks} returned no hooks`);
  install(hooks);
}

export function act<K extends keyof Actions>(name: K, ...args: Parameters<Actions[K]>): ReturnType<Actions[K]> {
  const f = actions[name] as ((...a: unknown[]) => unknown) | undefined;
  if (!f) throw new Error(`no hook handles ${name}`);
  const result = f(...structuredClone(args));
  if (result instanceof Promise) {
    result.catch(() => {});
    throw new Error(`the hook for ${name} is async; actions must return their result at once`);
  }
  return result as ReturnType<Actions[K]>;
}

/** Queues an event for `flush`, so that handlers never run inside a transaction or a half-done step. */
export function emit<K extends keyof Events>(name: K, data: Events[K]): void {
  queue.push({ name, data });
}
export const emitTask = (name: keyof Events & `task.${string}`, t: Task, detail = '') => emit(name, { task: t, detail });

/** Tells the handlers what happened since the last flush. Tasks are read again, so they are as the command left them. */
export async function flush(db: DatabaseSync): Promise<void> {
  const events = queue;
  queue = [];
  for (const { name, data } of events) {
    for (const { from, on } of listeners) {
      const f = on[name] as Handler<unknown> | undefined;
      if (!f) continue;
      try { await f(structuredClone(data.task ? { ...data, task: task(db, `${data.task.flow}/${data.task.id}`) } : data)); } catch (e) {
        console.error(`taskflow: ${from}: ${name} failed: ${(e as Error).message}`);
      }
    }
  }
}
