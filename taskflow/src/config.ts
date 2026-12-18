import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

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
export type Config = {
  worktreeRoot: string;
  reviewMapSkill: string;
  implementerModel: string;
  reviewer: { model: string; timeoutMinutes: number };
  maxReviewRounds: number;
  port: number;
  repos: Record<string, RepoConfig>;
};

export function loadConfig(): Config {
  const c: Config = JSON.parse(readFileSync(process.env.TASKFLOW_CONFIG ?? join(ROOT, 'config/config.json'), 'utf8'));
  c.worktreeRoot = expand(c.worktreeRoot);
  c.reviewMapSkill = expand(c.reviewMapSkill);
  for (const r of Object.values(c.repos)) r.path = expand(r.path);
  return c;
}

export const stateDir = () => expand(process.env.TASKFLOW_STATE ?? '~/.local/state/taskflow');
export const flowDir = (flow: string) => join(stateDir(), 'flows', flow);
export const taskDir = (flow: string, id: string) => join(flowDir(flow), 'tasks', id);
