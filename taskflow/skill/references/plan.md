# Plan format

```json
{
  "flow": "join-requests",
  "title": "Review join requests from the client",
  "questions": ["Can channel admins approve, or only workspace admins?"],
  "tasks": [
    {
      "id": "contract-1", "repo": "api", "category": "contract", "complexity": "medium", "sensitive": false,
      "title": "Join request contract", "deps": [],
      "goal": "What must be true afterwards, and why it matters",
      "scope": "What is in, and what is explicitly not",
      "done_when": ["An observable result someone can check"],
      "stop_if": ["A situation where the implementer should ask rather than decide"],
      "tests": ["mise exec -- mix test test/workcake_web/controllers/v2/join_request_test.exs"],
      "notes": "Files to start from, patterns to follow, repo skills to use"
    }
  ]
}
```

- `id`: what the task is for plus a number, because the user types it: `contract-1`, `api-1`, `client-1`,
  `integration-1`. Contract and integration tasks use those names whatever their repo; every other task uses
  its repo's name. Number in the order you expect them to run, and never reuse an ID within a flow
- `repo`: `api` or `client`
- `category`: `contract`, `migration`, `logic`, `ui`, `mechanical`, `integration`
- `complexity`: `low`, `medium`, `high`. `mechanical` + `high` is refused: split it
- `tests` run with bash from the worktree root, and must pass before the user sees the task

The implementer sees only its own spec and the repo. Put everything it needs in there.
Importing again replaces tasks that haven't started and makes them drafts again. Include only the
tasks you are adding or changing.
