import type { Api, Hooks } from '../src/hooks.ts';

/** My setup: review in nvim, and review-map minimized until cmd+b (toggle_float in system/rex/init.lua) shows it. */
export default (tf: Api): Hooks => ({
  use: [tf.kits.rex({
    quietTabs: tf.config.quietTabs,
    review: { name: 'nvim', command: (range) => ['nvim', `+PrReview ${range}`] },
    map: { minimized: true, hint: 'cmd+b shows and hides it' },
  })],
});
