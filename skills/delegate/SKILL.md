---
name: delegate
description: Hand coding work to OpenCode Go agents (investigate, implement and review, review) that run as one background command per task in a copy of the repository and return a short report and a patch. Load before planning or delegating a multi-step coding task, a bug hunt, a review, or a work queue.
allowed-tools: Bash(python3 ${CLAUDE_SKILL_DIR}/scripts/oca.py *)
---

# Delegating to OpenCode Go agents

`${CLAUDE_SKILL_DIR}/scripts/oca.py` runs OpenCode agents on a task. Each run works in its own copy of the repository (HEAD plus uncommitted and untracked files), so runs never touch the working tree or each other until you land them. Only the final report comes back to you.

## Roles

| Role | Does | Models |
| --- | --- | --- |
| `worker` | implements, runs the checks, gets reviewed, fixes, up to `maxRounds` rounds | implementer, then reviewer |
| `implementer` | implements and runs the checks, no review | implementer |
| `investigator` | answers a question with file:line evidence; edits nothing | reviewer |
| `reviewer` | reviews the uncommitted change in the working tree; edits nothing | reviewer |

## Running a task

Run it with the Bash tool, `run_in_background: true`, the task on standard input:

~~~bash
python3 ${CLAUDE_SKILL_DIR}/scripts/oca.py run worker --name fix-parser <<'TASK'
Goal: ...
Files: ...
Constraints: ...
```checks
cargo test -p parser
```
TASK
~~~

- Keep the command exactly in this shape (`python3 ${CLAUDE_SKILL_DIR}/scripts/oca.py ...` with the task in a heredoc), with nothing before or after it. Other shapes are not pre-approved and each one costs a permission check.
- The ```` ```checks ```` block lists commands, one per line. The script runs them itself after each round and reports their exit codes, so you do not need to run them again unless the report shows a failure.
- Independent tasks can run at the same time, each with its own `--name`. Do not poll: you are notified when a background command ends.
- To send follow-up instructions to a finished run, run the same command with `--resume NAME` and the instructions on stdin. The agents keep their earlier context.

## Writing the task

A task states what to change and why, the files when you know them, the behaviour wanted, the constraints, and the checks. Point to documents instead of restating them: the agents read the project's AGENTS.md and CLAUDE.md themselves. If a decision is left open, the agents are told to stop and say so; make the decision and resume.

## After a run

The report gives the status (`APPROVED`, `NOT APPROVED`, `CHECKS FAILING`, `DONE (not reviewed)`), the checks with exit codes, the change summary, the agent's report, and any open review findings.

1. Read the report. Read the patch file (its path is in the report) only where the change touches code that needs your own judgment: concurrency, security boundaries, persistence, public APIs, or anything the project's instructions name as high-risk.
2. `python3 ${CLAUDE_SKILL_DIR}/scripts/oca.py land NAME` applies the patch to the working tree, uncommitted. It fails without changing anything if the working tree moved under the change.
3. `python3 ${CLAUDE_SKILL_DIR}/scripts/oca.py clean NAME` deletes the copy (`clean --all` deletes every run of this repository).

## What the agents may do

- They write only inside their copy. On macOS a sandbox enforces this for every command, and also blocks reading `~/.ssh`, `~/.aws`, `~/.config/gh` and similar credential folders.
- OpenCode refuses `git push`, `gh`, `sudo`, `ssh`/`scp`, package publishing, uploads with `curl`, and piping downloads into a shell.
- On Linux there is no sandbox yet, only OpenCode's own permission rules.
