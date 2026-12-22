import type { Api, UserConfig } from '../src/load.ts';

const work = '~/workspace/pancake-work';

/** My taskflow. install.sh links it to ~/.config/taskflow/config.ts. */
export default (tf: Api): UserConfig => ({
  // Review in nvim, and keep review-map minimized until cmd+b (toggle_float in system/rex/init.lua) shows it.
  use: [tf.kits.rex({
    review: { name: 'nvim', command: (range) => ['nvim', `+PrReview ${range}`] },
    map: { minimized: true, hint: 'cmd+b shows and hides it' },
  })],

  worktreeRoot: `${work}/.worktrees`,
  repos: {
    api: tf.recipes.pancakeApi({ path: `${work}/pancake-work-api` }),
    client: tf.recipes.pancakeClient({ path: `${work}/pancake-work-client` }),
    peanut: {
      path: '~/workspace/personal/peanut',
      base: 'main',
      setup: ['[ ! -f mise.toml ] || mise trust -q mise.toml', '[ ! -f pubspec.yaml ] || mise exec flutter@3.47.8 -- flutter pub get'],
      gate: [tf.recipes.dartFormat('flutter@3.47.8')],
    },
  },
  reviewMapPlugin: `${work}/pancake-work-skills/plugins/review-map`,

  // Gemini takes turns with Claude, through pi.
  models: {
    helium: { harness: 'pi', model: 'antigravity/gemini-helium' },
    neon: { harness: 'pi', model: 'antigravity/gemini-4-neon' },
  },
  routing: { tiers: { low: ['sonnet', 'helium'], medium: ['opus', 'neon'], high: ['opus', 'neon'] } },
  presets: {
    opus: {
      coordinator: 'claude',
      implementer: { harness: 'claude', model: 'claude-opus-5-6' },
      reviewer: { harness: 'pi', model: 'antigravity/gemini-4-neon' },
      checker: { harness: 'claude', model: 'claude-opus-5-5' },
    },
  },
  prices: {
    'gemini-helium': { input: 1.5, output: 7.5, cacheRead: 0.075 },
    'gemini-4-neon': { input: 3, output: 15, cacheRead: 0.15 },
  },
});
