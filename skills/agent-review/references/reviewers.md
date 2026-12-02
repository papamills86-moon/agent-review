# Reviewers

## Built in

`agents list` shows the built-in reviewers and which are always on. `agents show <id>` prints one reviewer's instructions. Built-in ids cannot be replaced, and a file of yours that uses one is skipped with a warning (this can happen after an update adds a built-in reviewer: give your file another id); leave one off a run with `--exclude <id>` (Security cannot be excluded).

## When no specialist matched

A run's `warnings` (and `board`) say so when a request of some length seated only the always-on reviewers. That is a sign the board has no reviewer for the field, not an error: the prompt is still written. The script names no field and makes no call to find one. A second warning may name up to three built-in reviewers that came closest (one matching word each, not enough for a seat). If one of them fits what the person is asking, offer to run again with it (`--include <id>`); do not add it without asking, since every seat is a model call. If none fits and the person wants a reviewer for the field, write one as below, show it to them, and add it only when they say yes.

## Your own

A reviewer is a Markdown file with three fields and the instructions:

```markdown
---
id: data-engineer
name: Data Engineer
tags: [etl, pipeline, warehouse, schema, backfill]
---
Data Engineer. Lens: how data moves and is stored: pipeline failure and replay, schema changes and backfills, data quality checks, late or duplicate events, warehouse cost. Ignore UI and business strategy.
```

- `id`: lowercase words joined by hyphens, not a built-in id, and not one of the names the board uses for its own steps (`verdict`, `synthesis`, `compress`, `summary` and a few more; `agents add` says so).
- `tags`: words or short phrases. Only the first eight count, and a tag shorter than three characters, with no letter, or as generic as "app" or "users" is ignored. The reviewer becomes eligible when two of its tags appear in the request as whole words, and takes a seat only if one is left after the built-in reviewers that qualify. `--include <id>` always seats it. Prefer concrete terms.
- The instructions: two to five sentences that start with the title, name the risks this discipline catches, and say what to ignore. Do not ask for an output format; the board adds it.

To add one when the person asks: write the file somewhere outside `.agent-review/runs/`, then run `agents add <file.md>`. It is saved to the person's own reviewer folder (`agents path` prints it) and is used in every project. `agents remove <id>` deletes it.

## A project's reviewers

A repository can ship reviewers in `.agent-review/agents/*.md`, in the same format. They are off by default, because a cloned repository should not get to put text in front of the board without the person agreeing. Pass `--project-agents` to `start` only when the person asks to use them; the commands the script prints after that carry the flag. A run folder cannot turn them on by itself, and the script never prints the flag because of what a run folder says. They are read from `.agent-review/agents/` in the current folder, so continue such a run from the folder it was started in; if one of them is missing when the board is picked, the run stops and says which. Like the person's own reviewers, they are marked as custom, and the coding prompt trusts them less than the built-in board.
