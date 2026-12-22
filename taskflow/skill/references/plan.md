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
      "scope": {
        "in": ["One change per item", { "text": "A change with parts", "items": ["First part", "Second part"] }],
        "out": ["Something nearby that this task must leave alone"]
      },
      "sections": [
        {
          "title": "Wire shape", "lang": "json",
          "text": "Optional lead-in",
          "code": ["{", "  \"id\": 1,", "  \"state\": \"pending\"", "}"],
          "items": ["`state` is `pending`, `approved` or `rejected`"]
        }
      ],
      "done_when": ["An observable result someone can check"],
      "stop_if": ["A situation where the implementer should ask rather than decide"],
      "tests": ["mise exec -- mix test test/workcake_web/controllers/v2/join_request_test.exs"],
      "notes": ["Files to start from", "Patterns to follow", "Repo skills to use"]
    }
  ]
}
```

- `id`: what the task is for plus a number, because the user types it: `contract-1`, `api-1`, `client-1`,
  `integration-1`. Contract and integration tasks use those names whatever their repo; every other task uses
  its repo's name. Number in the order you expect them to run, and never reuse an ID within a flow
- `repo`: a repo from taskflow's config: `api`, `client` or `peanut`. Import lists them if you name another
- `category`: `contract`, `migration`, `logic`, `ui`, `mechanical`, `integration`. Outside `api`, `contract`
  is only a label for the review: nothing is exported
- `complexity`: `low`, `medium`, `high`. `mechanical` + `high` is refused: split it
- `implementer`: leave it out, and routing picks a model from the category and complexity. Name one from
  `peanut taskflow presets` only when the user asked for it
- `sections`: anything else the task needs, such as a wire shape, rules or a list of call sites. Each has a
  `title` and any of `text`, `code` (a list of lines) and `items`
- `tests` run with bash from the worktree root, and must pass before the user sees the task

**Write for a person skimming the spec in a browser.** The user approves the plan by reading it.

- One point per item, in a sentence or two. Use sub-items for parts, and never number points inside a sentence.
- JSON, code and payloads go in a section's `code`, formatted as you would format the file.
- File paths, identifiers and commands go in backticks.
- Import refuses text over 400 characters per item or 700 for `goal` and `text`, lists inside a sentence, and
  JSON in prose. Restructure what it refuses; don't drop detail to fit.

The implementer sees only its own spec and the repo. Put everything it needs in there.
Importing again replaces tasks that haven't started and makes them drafts again. Include only the
tasks you are adding or changing.
