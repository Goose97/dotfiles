import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Api, UserConfig } from '../../workspace/pancake-work/pancake-work-skills/plugins/taskflow/src/load.ts';

const work = join(homedir(), 'workspace/pancake-work');
/** What review-map runs on, whatever the preset's reviewer is. */
const REVIEW_MAP_MODEL = 'antigravity/gemini-4-neon';

/** My taskflow (pancake-work-skills/plugins/taskflow), linked from ~/.config/taskflow/config.ts. */
export default (tf: Api): UserConfig => ({
  use: [tf.kits.rex()],

  // I review in nvim, left of the implementer.
  actions: {
    'review.open': ({ task, label, tab, range, current }) => ({
      pane: current ?? tf.rex.split({ tab, cwd: task.worktree!, name: 'nvim', argv: ['nvim', `+PrReview ${range}`] }),
      where: `in the tab "${label}": nvim on the left, the implementer on the right`,
    }),
  },
  reviewCommands: {
    'review-map': {
      help: 'guided walkthrough of the change by review-map, in a floating pane that cmd+b shows and hides',
      run: ({ task, label, tab, base, current }) => {
        const request = `--local --base ${base}. The intent is stated in the spec that \`taskflow spec ${task.flow}/${task.id}\` prints. Don't change any files in this repository.`;
        const name = `review-${task.flow}-${task.id}`;
        // pi has review-map as a package. --no-approve ignores the repo's own pi files, so pi doesn't ask to trust each worktree.
        const argv = ['pi', '--no-approve', '--model', REVIEW_MAP_MODEL, '--name', name, '--', `/skill:review-map ${request}`];
        // The pane's name is what cmd+b looks for (toggle_float in system/rex/init.lua).
        return { pane: current ?? tf.rex.float({ tab, cwd: task.worktree!, name: 'review', argv, minimized: true }), where: `in the tab "${label}"; cmd+b shows and hides it` };
      },
    },
  },

  worktreeRoot: `${work}/.worktrees`,
  repos: {
    // Local develop for now: it holds the Dynamic Fields commit that isn't on origin yet. Drop `base` once it is pushed.
    api: tf.recipes.pancakeApi({ path: `${work}/pancake-work-api`, base: 'develop' }),
    client: tf.recipes.pancakeClient({ path: `${work}/pancake-work-client` }),
    web: tf.recipes.pancakeWeb({ path: `${work}/pancake-work-web` }),
    peanut: {
      path: '~/workspace/personal/peanut',
      base: 'main',
      // Not `build`: its Xcode output holds the path it was built at and fails to build in a worktree.
      seed: ['.dart_tool'],
      setup: ['[ ! -f mise.toml ] || mise trust -q mise.toml', '[ ! -f pubspec.yaml ] || mise exec flutter@3.47.8 -- flutter pub get'],
      gate: [tf.recipes.dartFormat('flutter@3.47.8')],
      implementerNotes: ['Before you commit, format the Dart files you changed: `mise exec flutter@3.47.8 -- dart format FILE...`. The checks refuse unformatted files.'],
    },
  },

  // Gemini takes turns with Claude, through pi.
  models: {
    helium: { harness: 'pi', model: 'antigravity/gemini-helium' },
    neon: { harness: 'pi', model: 'antigravity/gemini-4-neon' },
  },
  routing: { tiers: { low: ['sonnet', 'helium'], medium: ['opus', 'neon'], high: ['opus', 'neon'] } },
  presets: {
    // A strong model for every task, however small, and Gemini to review.
    strong: {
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
