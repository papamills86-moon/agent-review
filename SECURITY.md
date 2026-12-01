# Security

## Reporting a problem

Please do not open a public issue for a security problem. Use GitHub's private reporting instead: the **Security** tab of this repository, then **Report a vulnerability**. You get a private thread with the maintainer.

This is a one-person project. Expect a first answer within about a week.

## What counts

The parts people install and run on their own machine are in scope:

- the skill (`skills/agent-review/`) and its bundled script,
- the command-line tool (`packages/agent-review/`),
- the board logic both are built from (`supabase/functions/_shared/`).

Reports that are especially useful:

- an API key, or any other secret, that the tool writes to a run folder, prints or sends anywhere but the Anthropic API,
- the skill's script making a network call or reading a key (it is built to do neither),
- text in an idea, a reviewer file, a model answer or a run folder that gets the tool to write outside its run folder, turn on a project's reviewers without `--project-agents`, or remove the fixed safety rules from the finished prompt,
- a printed command that runs something else when pasted into a shell.

The hosted web app (`src/`, `supabase/functions/*/`) is the project's original form and is kept for reference. Reports about its code are welcome; there is no public instance to test against, so please do not probe one.

## Known limits

These are documented, not bugs:

- Key masking is a pattern match. A secret in a shape it does not know passes through, so keep secrets out of ideas and reviewer files.
- The finished prompt is written by a model from text it was given. The tool fences that text and adds fixed rules in code, but read a prompt before you hand it to an agent that can run commands.
- Continue only runs you created. A run folder that came with a clone or an archive is untrusted input.
- The build guard on the skill's script is a tripwire against an accidental import, not a sandbox.
