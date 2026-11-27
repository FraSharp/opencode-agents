---
name: delegate
description: How the main session runs work through the opencode-agents subagents (investigator, worker, implementer, reviewer) as a lead engineer, spending as little Claude usage as possible. Load before planning or delegating any multi-step coding task, a bug hunt, a review, or a work queue, whenever the opencode-agents agents are available.
---

# Leading with opencode-agents

You are the lead engineer. The opencode-agents subagents are your team: they run on OpenCode Go, so their steps cost no Claude usage, while every call you make re-sends your whole context. Your job is to decide, not to dig. Spend your own calls on decisions, specs, and checking the few things that matter.

## The team

| Agent | Model | Use it to | It returns |
|---|---|---|---|
| `opencode-agents:investigator` | reviewer model, read-only | Diagnose a bug, explain a failure, judge whether a test or the code is wrong, map how something works, answer a design question with evidence | Answer, file:line evidence, reproduction, confidence, fix direction, what it did not check |
| `opencode-agents:worker` | implementer, then reviewer, in a loop | Implement a settled step: it implements, the plugin runs the checks, the reviewer reviews, and they loop until approved or the round limit | Approval status, the checks the plugin ran with exit codes, the implementer's report, every round's findings |
| `opencode-agents:implementer`, `opencode-agents:reviewer` | one model each | Only when you want to steer a review round yourself | Their reports |

All of them run in the background. Start independent agents together, and do other work (or end your turn) while they run; you are notified when each reports. Steer a running agent with `SendMessage` instead of restarting it.

## Rules for your own calls

1. **Do not investigate code yourself.** No greps, `sed -n` reads or probe scripts to find out how something works or why it fails: ask the investigator. Read code yourself only to settle a specific point a report leaves in doubt, and then read just those lines.
2. **Write tickets, not essays.** A ticket says what and why, the exact files when you know them, the behaviour wanted, the constraints, and the checks. Point to documents instead of restating them; the agents receive the project's instruction files (CLAUDE.md, AGENTS.md) already.
3. **Give every worker ticket a checks block.** The plugin runs these commands itself on each submit, refuses a submission while one fails, and reports their real exit codes, so you do not need to re-run them:

   ````
   ```checks
   cargo build --locked
   cargo run -p my-test-runner -- --filter 'test(module::)'
   ```
   ````

   One command per line; `#` starts a comment. Each runs as the worker's own Bash call, under the session's permissions.
4. **For a bug fix, ask for proof.** The ticket asks for a test that fails without the fix and passes with it, and the report must show both.
5. **Keep your context small.** After each finished item (committed, or handed back to the person), compact. Do not paste large reports into later tickets; summarise what the next agent needs.

## The cycle for one item

1. **Understand.** If the cause or the right change is not already clear, send the investigator a question: what to find, what you already know, and what evidence you need back. Several independent questions go to several investigators at once.
2. **Decide.** From its report, settle the plan. If the report has no reproduction, has low confidence, or contradicts what you know, ask a sharper follow-up (`SendMessage` to the same investigator) rather than investigating yourself. Product decisions go to the person.
3. **Delegate.** Send the worker one settled step with its checks block.
4. **Accept.** Read the worker's report in this order, and stop as soon as you can decide:
   - Approved, and the plugin's checks all exit 0? Then read `git diff --stat`, and read the diff itself only where it touches a high-risk area (below) or the stat shows something unexpected. Spot-check one claim from the report against the code.
   - Not approved after the round limit, or marked unreviewed? The open findings are yours to settle: decide each one, then send the worker a corrected step, or take the step to a Claude implementer if the work needs judgment the team did not show.
5. **Commit** (when the person asked for commits), then compact.

## High-risk areas

The project's instructions name the areas where you read every changed line yourself, whatever the review said (in a Rust shell, for example: locks, `unsafe`, sandboxing and capabilities, engine routing). Where they name none, treat concurrency, security boundaries, data persistence and public APIs as high-risk.

## Where the team is weak

- **Timing and concurrency bugs.** Models diagnose races confidently and wrongly. Require a reproduction that fails reliably before accepting a diagnosis, and read the fix yourself.
- **Shared blind spots.** The worker's implementer and reviewer can agree on the same mistake. An approval narrows what you check; it does not remove the high-risk reading.
- **Unstated decisions.** Agents fill gaps with guesses. When a ticket leaves a choice open, they should stop and say so; if a report shows a guess, decide it yourself.

## Ticket templates

Investigator:

```
Question: <what to find out>.
Known: <what you already know or suspect; what was ruled out>.
Evidence wanted: <e.g. the failing sequence with file:line; a reproduction command and its output>.
Scope: <files or areas to start from>, read-only.
```

Worker:

```
Goal: <behaviour wanted>, because <why>.
Plan: <the settled change, step by step, with exact files>.
Constraints: <project rules that matter here; what must not change>.
Proof: <for a fix: the test that fails before and passes after>.
```checks
<command>
```
```
