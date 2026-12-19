# taskflow

My agent workflow: a coordinator plans a graph of small tasks, implementers work in their own worktrees
and Rex tabs, I review, Gemini reviews adversarially, and each task lands as one commit on `feat/<flow>`.

Both my guided review (review-map) and the adversarial one run in pi, on `reviewer.model`. For my review, the
implementer's tab gets nvim with `:PrReview` on the left. `peanut taskflow review-map` in that tab
adds review-map when I want it, in a minimized floating pane (cmd+b).
Accepting a task closes that tab; its worktree goes once the commit lands, because the adversarial review and
rebase still need it.

Start Claude Code on Fable and run `/taskflow`, then describe the feature. `peanut taskflow help` lists every command
The coordinator starts the web UI (http://127.0.0.1:4747) and opens it. `peanut taskflow ui` does it by hand.

| Where | What |
|---|---|
| `skill/` | Coordinator, implementer and reviewer instructions. `install.sh` links it into `~/.claude/skills/taskflow` |
| `src/` | The command and web UI, run by `bin/peanut` |
| `config/matrix.json` | Category × complexity → what my review consists of |
| `config/config.json` | Models, repos, worktree setup, checks |
| `~/.local/state/taskflow` | SQLite state, plus specs, reports, packets and reviews as files |
| `~/workspace/pancake-work/.worktrees` | One worktree per task. `feat/<flow>` has none: check it out in the repo itself when you want to run it |

Needs Node 24+, Rex, Claude Code and pi. No npm dependencies. `npm test` runs the whole flow against
throwaway git repos, with stand-ins for Rex and pi.

- API tests share one database, so they run one at a time, behind the `api-test` lock. Tests I run by hand don't take it.
- The client's SDK generator only downloads from a server. taskflow runs it unmodified, with a `curl` in front
  that serves the contract snapshot (`applyContract` in `src/ops.ts`). If that script changes how it downloads, fix it there.
