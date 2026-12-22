import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { LEVELS, type Level } from './matrix.ts';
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
  testLock?: string;
  contract?: { command: string; files: Record<string, string> };
  applyContract?: string;
};
export const HARNESSES = ['claude', 'pi'] as const;
export type Harness = (typeof HARNESSES)[number];
/** Who does each job. The coordinator is whoever runs the skill; the preset only says which one it is meant for. */
export type Preset = {
  coordinator: Harness;
  /** One model for every task, or "route": each task gets one from `routing`. */
  implementer: { harness: Harness; model: string } | 'route';
  reviewer: { harness: Harness; model: string };
  /** Reads each task for the coordinator, so the coordinator keeps the verdict and not the diff. */
  checker: { harness: Harness; model: string };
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
  /** The review-map plugin for a Claude Code reviewer, which doesn't have it installed. pi has it as a package. */
  reviewMapPlugin?: string;
  reviewer: { timeoutMinutes: number };
  /** Defaults to the reviewer's. */
  checker?: { timeoutMinutes: number };
  maxReviewRounds: number;
  /** The hooks file (hooks.ts), relative to this config. Without one, the Rex kit runs with its defaults. */
  hooks?: string;
  /** For the hooks file: mute the flow's tabs except while they wait on the user. On unless this is false. */
  quietTabs?: boolean;
  port: number;
  repos: Record<string, RepoConfig>;
};

export function loadConfig(): Config {
  const file = process.env.TASKFLOW_CONFIG ?? join(ROOT, 'config/config.json');
  const c: Config = JSON.parse(readFileSync(file, 'utf8'));
  if (c.hooks) c.hooks = resolve(dirname(file), expand(c.hooks));
  c.worktreeRoot = expand(c.worktreeRoot);
  for (const r of Object.values(c.repos)) r.path = expand(r.path);
  if (!c.presets?.[c.defaultPreset]) throw new Error(`config: defaultPreset "${c.defaultPreset}" is not in presets`);
  for (const [name, p] of Object.entries(c.presets)) {
    if (!HARNESSES.includes(p.coordinator)) throw new Error(`config: preset ${name}: coordinator is ${HARNESSES.join(' or ')}`);
    if (p.implementer === 'route') {
      if (!c.routing) throw new Error(`config: preset ${name} routes its tasks, but there is no routing`);
    } else if (!HARNESSES.includes(p.implementer?.harness) || !p.implementer.model) throw new Error(`config: preset ${name}: implementer needs a harness (${HARNESSES.join(' or ')}) and a model`);
    if (!HARNESSES.includes(p.reviewer?.harness) || !p.reviewer.model) throw new Error(`config: preset ${name}: reviewer needs a harness (${HARNESSES.join(' or ')}) and a model`);
    if (!HARNESSES.includes(p.checker?.harness) || !p.checker.model) throw new Error(`config: preset ${name}: checker needs a harness (${HARNESSES.join(' or ')}) and a model`);
    if (p.reviewer.harness === 'claude' && !c.reviewMapPlugin) throw new Error(`config: preset ${name} reviews in Claude Code, which needs reviewMapPlugin`);
  }
  for (const [name, m] of Object.entries(c.models ?? {})) if (!HARNESSES.includes(m.harness) || !m.model) throw new Error(`config: model ${name} needs a harness (${HARNESSES.join(' or ')}) and a model`);
  if (c.routing) {
    for (const l of LEVELS) if (!c.routing.tiers?.[l]?.length) throw new Error(`config: routing has no models for ${l}`);
    for (const n of [...LEVELS.flatMap((l) => c.routing!.tiers[l]), c.routing.escalate.to]) if (!c.models?.[n]) throw new Error(`config: routing names the model "${n}", which isn't in models`);
  }
  if (c.reviewMapPlugin) c.reviewMapPlugin = expand(c.reviewMapPlugin);
  return c;
}

/** The harness this command runs under, from the variables each one sets for its shell commands. */
export function currentHarness(): Harness | undefined {
  if (process.env.PI_CODING_AGENT === 'true') return 'pi';
  if (process.env.CLAUDECODE) return 'claude';
  return undefined;
}

/** The preset asked for; otherwise the first one made for the harness running this; otherwise the default. */
export function choosePreset(c: Config, asked?: string): string {
  if (asked) {
    if (!c.presets[asked]) throw new Error(`unknown preset "${asked}" (${Object.keys(c.presets).join(', ')})`);
    return asked;
  }
  const here = currentHarness();
  return Object.entries(c.presets).find(([, p]) => p.coordinator === here)?.[0] ?? c.defaultPreset;
}

export const stateDir = () => expand(process.env.TASKFLOW_STATE ?? '~/.local/state/taskflow');
export const flowDir = (flow: string) => join(stateDir(), 'flows', flow);
export const taskDir = (flow: string, id: string) => join(flowDir(flow), 'tasks', id);
