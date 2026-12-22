# taskflow

My agent workflow: a coordinator plans a graph of small tasks, implementers work in their own worktrees
and Rex tabs, I review, a second model reviews adversarially, and each task lands as one commit on `feat/<flow>`.

A preset in the config says who does what. `taskflow presets` lists them:

| Preset | Coordinator | Implementers | Reviewer | Checker |
|---|---|---|---|---|
| `claude` (default) | Claude Code | by task | Claude Code, `claude-opus-5-5` | Claude Code, `claude-opus-5-5` |
| `pi` | pi | by task | Claude Code, `claude-opus-5-5` | Claude Code, `claude-opus-5-5` |
| `opus` | Claude Code | Claude Code, `claude-opus-5-6` | pi, Gemini | Claude Code, `claude-opus-5-5` |

"By task" means `routing` in the config picks the model when the plan is imported, so I see it before I approve:

| Tier | Models |
|---|---|
| low | Sonnet, Gemini Helium |
| medium, high, sensitive, contract, migration | Opus, Gemini Neon |

A tier's models take turns within each category, so they get the same kinds of tasks. A plan task can name its
`implementer`, and `taskflow assign REF MODEL` changes it, also after it started: the new model goes on in a new
session. After two rounds of fixes taskflow suggests moving the task to Opus. Both routing presets share one reviewer,
because a different reviewer finds different things and the models couldn't be compared.

`taskflow stats` shows what each model cost and how it did: dollars, time, rounds, turns, tokens, first-gate pass
rate, and findings. `--by complexity`, `category` or `task` splits it, `--json` has every field. A task that moved to
another model counts for the one that started it, with everything it cost. Implementers' numbers come from the session
logs of Claude Code and pi, copied to the database before cleanup; the reviewer's and checker's are recorded as they
run (`src/usage.ts`). Dollars use the list `prices` in the config, so update those when they change. The Antigravity
bridge logs tokens only when a run ends, so a run cut short is missing and its cost gets a `+`. Its turns count tool
calls and Claude's count messages, so compare turns only within a family.

The coordinator is wherever I start the skill, and a new flow takes the preset made for that harness; `plan import
--preset NAME` picks another. A task keeps the implementer it started with, so changing a flow's preset only affects
tasks that haven't started. pi implementers get the repo's `.claude/skills` through `--skill`, since pi doesn't look there.

The adversarial review runs on the preset's reviewer, with read-only tools: Read, Grep and Glob in Claude Code. My own review
is set up in my config. The implementer's tab gets nvim with `:PrReview` on the left, and `taskflow review-map` in that
tab adds review-map when I want it, on the same reviewer, in a minimized floating pane (cmd+b).
The checker reads each task for the coordinator (`taskflow check`, which the gate runs once its checks pass): spec, report and diff, and
then only what changed since its last read, or the adversarial findings against the code. It runs headless in the
same clean export as the adversarial review. The coordinator keeps its verdict instead of the diff, which keeps its
context small over a long flow; decisions I make in conversation go into `taskflow note`, so compacting the
coordinator loses nothing.

Accepting a task closes that tab; its worktree goes once the commit lands, because the adversarial review and
rebase still need it.

The integration task is mine: nobody starts it. When it's ready I check out `feat/<flow>` in both repos, run them,
and record the result with `taskflow verify FLOW/TASK pass` or `fail what broke`, which wakes the coordinator.

Start Claude Code on Fable and run `/taskflow`, or start pi and run `/skill:taskflow`, then describe the feature. `taskflow help` lists every command
The coordinator starts the web UI (http://127.0.0.1:4747) and opens it. `taskflow ui` does it by hand. pi has no
background commands, so `pi/taskflow.ts` (an extension `install.sh` links into `~/.pi/agent/extensions`) adds a
`taskflow_background` tool: it runs `taskflow …` and wakes the coordinator with the output when it exits, so I can
talk to it while it waits. The tool only switches on once the taskflow skill loads. The UI starts with `--detach` there.

Each new flow gets a Rex session named after it. Importing its plan moves the coordinator's tab there, renamed to
"coordinator", and the implementers' tabs open beside it.

## Config

taskflow reads `~/.config/taskflow/config.ts` (or the file in `TASKFLOW_CONFIG`). Only `repos` is required. The rest
changes the defaults in `src/defaults.ts`, which need only Claude Code: objects merge, lists and other values replace, and
`null` takes a default away. Node runs the file as it is, so there is nothing to build.

```ts
export default (tf) => ({
  repos: {
    api: tf.recipes.pancakeApi({ path: '~/code/pancake-work-api' }),
    client: tf.recipes.pancakeClient({ path: '~/code/pancake-work-client' }),
    mine: { path: '~/code/mine', base: 'origin/main', setup: ['npm ci'], gate: ['npm run lint'] },
  },
  routing: { tiers: { low: ['haiku'] } },
});
```

A recipe (`src/recipes/`) holds a repo's setup, checks and contract; what you pass replaces its parts. A repo's options are
listed with `RepoConfig` in `src/config.ts`. Claude Code and pi each have an adapter in `src/harness/`, which is what
another harness would need.

## Hooks

The skill holds the workflow and nothing about the setup. `taskflow guide` prints the rest for the coordinator: how its
harness runs things in the background, what the kit does with tabs, and each repo's `notes`. A kit or config adds to it
with `guide`, and a repo's `implementerNotes` go into its implementers' instructions.

The core decides what happens to a task. Hooks decide where agents run and who hears about it. They go in the same config
file. Without any, taskflow uses the Rex kit: a session per flow, a tab per implementer, and quiet tabs.

```ts
export default (tf) => ({
  repos: { /* ... */ },
  use: [tf.kits.rex({ quietTabs: true })],
  actions: {
    'review.open': ({ task, label, tab, range, current }) => ({
      pane: current ?? tf.rex.split({ tab, cwd: task.worktree, name: 'diff', argv: ['lazygit'] }),
      where: `in the tab "${label}", on the left`,
    }),
  },
  on: { 'task.reported': ({ task }) => { tf.sh`say ${task.id} reported`; } },
});
```

- **Actions** are jobs the core depends on, such as opening an implementer. Each has one handler, and a later one replaces
  an earlier one. It returns its result at once; if it throws, the step fails.
- **Events** tell what happened, such as `task.reported`. Any number of handlers can listen, and they may be async. They run
  after the state is saved, in the process that ran the command, so a failure is only a warning. If that process is
  killed first, the event is lost.
- **Kits** are bundles of both. `src/kits/rex.ts` is the only one so far.

`src/hooks.ts` lists every action and event with what it gets. Panes and tabs are handles that only the hooks can read.

**How you review is yours to set up**, and no kit does it. Without `review.open`, `submit` gives you the `git diff` command to
run. With it, you get the change as you like it: `tf.rex.split` and `tf.rex.float` open panes in the implementer's tab.
`reviewCommands` adds commands of your own, such as a guided walkthrough: `taskflow NAME [REF]`. `config/config.ts` has mine.
taskflow closes these panes when the task moves on. A handle from elsewhere needs its own `pane.alive` and `pane.close`.

## Rex

Rex notifies whenever an agent's turn ends, which in a flow is mostly agents handing work to each other. So taskflow
mutes the tabs it runs in, the coordinator's and each implementer's, and unmutes one only while it waits on me: a plan
to approve, a task to review, an escalated finding, the integration task, or something the coordinator flags with
`needs-user`. `ls` shows what is waiting. This needs Remote Control on in Rex's settings (General); without it the tabs
notify as before. `tf.kits.rex({ quietTabs: false })` turns it off.

| Where | What |
|---|---|
| `skill/` | Coordinator, implementer and reviewer instructions. `install.sh` links it into `~/.claude/skills` and `~/.agents/skills` (pi) |
| `src/`, `bin/taskflow` | The command and web UI. `install.sh` links it into `~/.local/bin` |
| `src/hooks.ts`, `src/kits/` | The hook points, and the Rex kit |
| `src/harness/`, `src/recipes/` | Claude Code and pi; the Pancake repos |
| `config/matrix.json` | Category × complexity → what my review consists of |
| `config/config.ts` | My config: repos, Gemini models and routing, nvim for reviews. `install.sh` links it to `~/.config/taskflow` |
| `~/.local/state/taskflow` | SQLite state, plus specs, reports, packets and reviews as files |
| `~/workspace/pancake-work/.worktrees` | One worktree per task. `feat/<flow>` has none: check it out in the repo itself when you want to run it |

Needs Node 24+, Rex and pi, plus Claude Code for the `claude` preset. No npm dependencies. `npm test` runs the whole flow against
throwaway git repos, with stand-ins for Rex and pi.

- API tests share one database, so they run one at a time, behind the `api-test` lock. Tests I run by hand don't take it.
- The client's SDK generator only downloads from a server. taskflow runs it unmodified, with a `curl` in front
  that serves the contract snapshot (`serveContract` in `src/recipes/pancake.ts`). If that script changes how it downloads, fix it there.
