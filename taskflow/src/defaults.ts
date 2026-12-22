import type { Config } from './config.ts';

/** What a config file starts from. It needs only Claude Code: other models are for each user to add. */
export const defaults: Config = {
  worktreeRoot: '~/.local/state/taskflow/worktrees',
  defaultPreset: 'claude',
  presets: {
    claude: {
      coordinator: 'claude',
      implementer: 'route',
      reviewer: { harness: 'claude', model: 'claude-opus-5-5' },
      checker: { harness: 'claude', model: 'claude-opus-5-5' },
    },
    pi: {
      coordinator: 'pi',
      implementer: 'route',
      reviewer: { harness: 'claude', model: 'claude-opus-5-5' },
      checker: { harness: 'claude', model: 'claude-opus-5-5' },
    },
  },
  models: {
    haiku: { harness: 'claude', model: 'claude-haiku-5-5' },
    sonnet: { harness: 'claude', model: 'claude-sonnet-5-6' },
    opus: { harness: 'claude', model: 'claude-opus-5-6' },
  },
  routing: {
    tiers: { low: ['sonnet'], medium: ['opus'], high: ['opus'] },
    alwaysHigh: ['contract', 'migration'],
    escalate: { to: 'opus', after: 2 },
  },
  prices: {
    'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, cacheWrite1h: 0.2,
      over: { tokens: 100000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625, cacheWrite1h: 1 } },
    'claude-sonnet-5-6': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, cacheWrite1h: 4 },
    'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, cacheWrite1h: 8 },
    'claude-opus-5-6': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, cacheWrite1h: 8 },
  },
  reviewer: { timeoutMinutes: 20 },
  checker: { timeoutMinutes: 15 },
  maxReviewRounds: 2,
  port: 4747,
  repos: {},
};
