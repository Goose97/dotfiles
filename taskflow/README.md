# taskflow

My agent workflow: a coordinator plans a graph of small tasks, implementers work in their own worktrees
and Rex tabs, I review, Gemini reviews adversarially, and each task lands as one commit on `feat/<flow>`.

Start Claude Code on Fable and run `/taskflow`, then describe the feature. `peanut taskflow help` lists every command
and `peanut taskflow ui` shows the graph at http://127.0.0.1:4747.

| Where | What |
|---|---|
| `skill/` | Coordinator, implementer and reviewer instructions. `install.sh` links it into `~/.claude/skills/taskflow` |
| `src/` | The command and web UI, run by `bin/peanut` |
| `config/matrix.json` | Category × complexity → what my review consists of |
| `config/config.json` | Models, repos, worktree setup, checks |
| `~/.local/state/taskflow` | SQLite state, plus specs, reports, packets and reviews as files |
| `~/workspace/pancake-work/.worktrees` | One worktree per task, and `<flow>--main` for the feature branch |

Needs Node 24+, Rex, Claude Code and pi. No npm dependencies. `npm test` runs the whole flow against
throwaway git repos, with stand-ins for Rex and pi.

- API tests share one database, so they run one at a time, behind the `api-test` lock. Tests I run by hand don't take it.
- The client's SDK generator only downloads from a server. taskflow runs it unmodified, with a `curl` in front
  that serves the contract snapshot (`applyContract` in `src/ops.ts`). If that script changes how it downloads, fix it there.
