import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { type Config, configFile, expand, validate } from './config.ts';
import { defaults } from './defaults.ts';
import { type Hooks, install, sh } from './hooks.ts';
import { rexKit } from './kits/rex.ts';
import { dartFormat, pancakeApi, pancakeClient } from './recipes/pancake.ts';

/** What a config file gets: `export default (tf) => ({ use: [tf.kits.rex()], repos: { ... } })`. */
export const api = { kits: { rex: rexKit }, recipes: { pancakeApi, pancakeClient, dartFormat }, sh };
export type Api = typeof api;

type Deep<T> = T extends (...a: any[]) => any ? T : T extends unknown[] ? T : T extends object ? { [K in keyof T]?: Deep<T[K]> | null } : T;
/** What it returns: only what differs from the defaults (defaults.ts), its repos, and its hooks. */
export type UserConfig = Hooks & Deep<Omit<Config, 'repos'>> & Pick<Config, 'repos'>;

const plain = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
/** Objects merge, anything else replaces, and null takes a default away. */
export function merge(base: unknown, mine: unknown): unknown {
  if (mine === undefined) return base;
  if (!plain(base) || !plain(mine)) return mine;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(mine)) if (v === null) delete out[k]; else out[k] = merge(base[k], v);
  return out;
}

const KEYS = [...Object.keys(defaults), 'reviewMapPlugin'];

/** Reads the user's config file over the defaults, and installs its hooks. */
export async function loadConfig(): Promise<Config> {
  const file = configFile();
  if (!existsSync(file)) throw new Error(`no config at ${file}. It names your repos, for example:\n  export default (tf) => ({ repos: { app: { path: '~/code/app', base: 'origin/main' } } })`);
  const make = (await import(pathToFileURL(file).href)).default;
  if (typeof make !== 'function') throw new Error(`${file} must export a default function: export default (tf) => ({ repos: { ... } })`);
  const mine = await make(api);
  if (!plain(mine)) throw new Error(`${file} must return an object`);
  const { name, use = [rexKit()], actions, on, ...settings } = mine as Hooks & Record<string, unknown>;
  const unknown = Object.keys(settings).filter((k) => !KEYS.includes(k));
  if (unknown.length) throw new Error(`config: unknown ${unknown.join(', ')} (${['use', 'actions', 'on', ...KEYS].join(', ')})`);
  const c = copy(merge(defaults, settings)) as Config;
  validate(c);
  c.worktreeRoot = expand(c.worktreeRoot);
  for (const r of Object.values(c.repos)) r.path = expand(r.path);
  if (c.reviewMapPlugin) c.reviewMapPlugin = expand(c.reviewMapPlugin);
  install({ name, use, actions, on });
  return c;
}

/** A copy whose objects are its own, so that loading doesn't write to the defaults or the user's. Functions stay. */
const copy = (x: unknown): unknown => (plain(x) ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, copy(v)])) : x);
