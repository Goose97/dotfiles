import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { currentHarness, type Harness, HARNESSES } from './harness/index.ts';
import { LEVELS, type Level } from './matrix.ts';
import type { Task } from './store.ts';
import type { Price } from './usage.ts';

export const ROOT = resolve(import.meta.dirname, '..');
export const expand = (p: string) => (p.startsWith('~/') ? join(homedir(), p.slice(2)) : p);

export type RepoConfig = {
  path: string;
  base: string;
  link?: string[];
  seed?: string[];
  seedIgnored?: { exclude: string[] };
  setup?: string[];
  gate?: string[];
  /** A lock for what the tests of all worktrees share, such as a database. */
  testLock?: string;
  /** What the coordinator has to know about this repo, and what an implementer in it has to. */
  notes?: string[];
  implementerNotes?: string[];
  contract?: { command: string; files: Record<string, string> };
  /** Brings a contract into this repo, say by generating an SDK. It finds the files in $TASKFLOW_CONTRACT. `env` can prepare
   * an empty folder for the command, and returns more variables for it. */
  applyContract?: { command: string; env?: (dir: string) => Record<string, string> };
};
/** Who does each job. The coordinator is whoever runs the skill; the preset only says which one it is meant for. */
export type Preset = {
  coordinator: Harness;
  /** One model for every task, or "route": each task gets one from `routing`. */
  implementer: { harness: Harness; model: string } | 'route';
  reviewer: { harness: Harness; model: string };
  /** Reads each task for the coordinator, so the coordinator keeps the verdict and not the diff. */
  checker: { harness: Harness; model: string };
};
export type ReviewCommand = {
  /** One line for `help` and the guide. */
  help: string;
  /**
   * Opens a pane for the human and returns it. `base` is where what they haven't seen starts, `reviewer` the preset's
   * model for reviews, and `current` the pane this command opened before, if it is still open.
   */
  run: (x: { task: Task; label: string; tab: string; base: string; reviewer: { harness: Harness; model: string }; current: string | null }) => { pane: string; where: string };
};
export type Config = {
  worktreeRoot: string;
  defaultPreset: string;
  presets: Record<string, Preset>;
  /** Implementers by the short name that plans, `assign` and `routing` use. */
  models?: Record<string, { harness: Harness; model: string }>;
  routing?: {
    /** The models that share each complexity's tasks. */
    tiers: Record<Level, string[]>;
    /** Categories that take the high tier whatever their complexity, as sensitive tasks do. */
    alwaysHigh: string[];
    /** Suggest this model once a task has come back this many times. */
    escalate: { to: string; after: number };
  };
  /** List prices by model, without the provider. */
  prices?: Record<string, Price>;
  /** Commands of the user's own for looking at a task: `taskflow NAME [REF]`. A built-in command of the same name wins. */
  reviewCommands?: Record<string, ReviewCommand>;
  reviewer: { timeoutMinutes: number };
  /** Defaults to the reviewer's. */
  checker?: { timeoutMinutes: number };
  maxReviewRounds: number;
  port: number;
  repos: Record<string, RepoConfig>;
};

export const configFile = () => expand(process.env.TASKFLOW_CONFIG ?? '~/.config/taskflow/config.ts');

export function validate(c: Config): void {
  for (const [name, x] of Object.entries(c.reviewCommands ?? {})) if (typeof x?.run !== 'function' || !x.help) throw new Error(`config: review command ${name} needs help and a run function`);
  if (!Object.keys(c.repos ?? {}).length) throw new Error('config: name at least one repo in repos');
  for (const [name, r] of Object.entries(c.repos)) if (!r?.path || !r.base) throw new Error(`config: repo ${name} needs a path and a base branch`);
  if (!c.presets?.[c.defaultPreset]) throw new Error(`config: defaultPreset "${c.defaultPreset}" is not in presets`);
  for (const [name, p] of Object.entries(c.presets)) {
    if (!HARNESSES.includes(p.coordinator)) throw new Error(`config: preset ${name}: coordinator is ${HARNESSES.join(' or ')}`);
    if (p.implementer === 'route') {
      if (!c.routing) throw new Error(`config: preset ${name} routes its tasks, but there is no routing`);
    } else if (!HARNESSES.includes(p.implementer?.harness) || !p.implementer.model) throw new Error(`config: preset ${name}: implementer needs a harness (${HARNESSES.join(' or ')}) and a model`);
    if (!HARNESSES.includes(p.reviewer?.harness) || !p.reviewer.model) throw new Error(`config: preset ${name}: reviewer needs a harness (${HARNESSES.join(' or ')}) and a model`);
    if (!HARNESSES.includes(p.checker?.harness) || !p.checker.model) throw new Error(`config: preset ${name}: checker needs a harness (${HARNESSES.join(' or ')}) and a model`);
  }
  for (const [name, m] of Object.entries(c.models ?? {})) if (!HARNESSES.includes(m.harness) || !m.model) throw new Error(`config: model ${name} needs a harness (${HARNESSES.join(' or ')}) and a model`);
  if (c.routing) {
    for (const l of LEVELS) if (!c.routing.tiers?.[l]?.length) throw new Error(`config: routing has no models for ${l}`);
    for (const n of [...LEVELS.flatMap((l) => c.routing!.tiers[l]), c.routing.escalate.to]) if (!c.models?.[n]) throw new Error(`config: routing names the model "${n}", which isn't in models`);
  }
}

/** The preset asked for; otherwise one made for the harness running this, the default if it is; otherwise the default. */
export function choosePreset(c: Config, asked?: string): string {
  if (asked) {
    if (!c.presets[asked]) throw new Error(`unknown preset "${asked}" (${Object.keys(c.presets).join(', ')})`);
    return asked;
  }
  const here = currentHarness();
  if (c.presets[c.defaultPreset].coordinator === here) return c.defaultPreset;
  return Object.entries(c.presets).find(([, p]) => p.coordinator === here)?.[0] ?? c.defaultPreset;
}

export const stateDir = () => expand(process.env.TASKFLOW_STATE ?? '~/.local/state/taskflow');
export const flowDir = (flow: string) => join(stateDir(), 'flows', flow);
export const taskDir = (flow: string, id: string) => join(flowDir(flow), 'tasks', id);
