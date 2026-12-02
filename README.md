# opencode-agents

Native Claude Code subagents whose model runs on an [OpenCode Go](https://opencode.ai) subscription instead of Claude. Claude Code runs the agent loop, the tools, the permissions, the background task list and `SendMessage` steering exactly as for any subagent; only the model requests go to OpenCode Go, so the agents' own steps spend none of your Claude usage. (In auto mode, Claude Code's permission classifier still judges some of their calls: see [Auto mode](#how-it-works).)

> The planning and the architecture are by me; everything else was written by an LLM under my direction.

| Agent | Default model | Default effort | Tools |
|---|---|---|---|
| `opencode-agents:implementer` | DeepSeek V4.1 Flash | `max` | Read, Edit, Write, Bash |
| `opencode-agents:reviewer` | Muse Spark 1.3 Contributor | `xhigh` | Read, Bash |
| `opencode-agents:worker` | both, in turn | as above | Read, Edit, Write, Bash while implementing; Read, Bash while reviewing |
| `opencode-agents:investigator` | the reviewer model | the reviewer effort | Read, Bash |

The plugin also ships a skill, `opencode-agents:delegate`: the playbook for the main session as lead engineer (never investigating code itself, writing short tickets, accepting work by its checks and high-risk diff). Point your project instructions at it, for example a line in `CLAUDE.md` or `AGENTS.md`: *Before delegating, load the `opencode-agents:delegate` skill.*

Ways to use them:

- **Investigator.** Ask it a question instead of reading code yourself: a bug to diagnose, a failure to explain, a test to judge. It reproduces, finds the cause, and reports the answer with file:line evidence, the reproduction, its confidence and where the fix belongs. It never changes the project.

- **Worker (recommended).** Your main model plans and hands a settled step to the worker. The implementer model works until it submits; the reviewer model then reviews the working tree and either approves or sends findings back, and the two loop until the review approves or `maxRounds` is reached. Your main model receives one report: whether it was approved, the implementer's report, each round's findings and the checks as the reviewer ran them. It then verifies what matters to it rather than running the review itself.
- **Separately.** Your main model hands a step to the implementer, sends the result to the reviewer, and verifies the reviewer's findings itself.

## Install

```sh
claude plugin marketplace add FraSharp/opencode-agents
claude plugin install opencode-agents@opencode-agents --scope user
```

Or from a clone: `claude plugin marketplace add /path/to/opencode-agents`, then the same install command. It needs Claude Code 2.1.332 or later and an OpenCode Go subscription.

## Setup

1. Create an API key at <https://opencode.ai/console/account#api-keys>.
2. Store it: `claude plugin configure opencode-agents` (the key goes to secure storage), or export `OPENCODE_API_KEY`.
3. For live streaming, `curl` 8.3 or newer on `PATH`. Without it the plugin uses Claude Code's HTTP client, and each step's output appears when the step ends.

## Settings

Set them with `claude plugin configure opencode-agents`; all but the key also appear in `/config`.

| Setting | Default | Meaning |
|---|---|---|
| `implementerModel`, `reviewerModel` | as above | Any OpenCode Go model id. The API each model is served by is read from OpenCode Go's model list. |
| `implementerEffort`, `reviewerEffort` | `max`, `xhigh` | Must be a level the model takes; a wrong one is reported with the valid levels. |
| `reviewerGuard` | `checks` | `checks`: the reviewer may run commands (tests, builds) under your permissions, and its report warns when the working tree changed while it ran. `read-only`: every call Claude Code cannot show to be a read is refused. |
| `maxRounds` | `3` | How many implement-and-review rounds the worker runs (1–10) before it reports with the last round's findings still open. |
| `background` | `true` | Every spawn runs in the background. Off, the caller chooses. |
| `compactAt` | `400000` | Context size, in tokens (at least 100000), past which an agent's older messages are summarised by its own model. |
| `transport` | `stream` | `http` sends requests through Claude Code's HTTP client, which an organization's network policy sees, without live streaming. |
| `includeAutoMemory` | `false` | Also send Claude Code's auto-memory files with the project instructions. |
| `judgeCalls` | `true` | In auto mode, the classifier judges the agents' non-read calls (one small Claude request each). `false`: no classifier request is made; a built-in rule list (`hooks/guard.ts`) instead refuses dangerous commands (recursive deletes of `/`, `~` or the project, `sudo`, `git push`/`reset --hard`/`clean`, piping downloads to a shell, uploads, `ssh`/`scp`, publishing, secrets and dotfiles) and edits outside the project. It matches command text, so an obfuscated command can slip past. |

## What the agents are given

- The task, and the whole conversation of the agent's run: its messages and every tool result (file contents, diffs, command output). Everything an agent reads goes to OpenCode Go.
- A role prompt, the working directory, OS and date.
- The instruction files the session loaded (`CLAUDE.md`, `AGENTS.md`, rules files: user, project, local and managed), as a native subagent gets them. Auto-memory is left out unless `includeAutoMemory` is on, because it goes to a third-party provider.
- Images from tool results for models that read images, and PDFs for models that read PDFs; anything else becomes a note saying it was omitted.

## How it works

The plugin registers the four agent types and answers every model step of their loops itself (`turn.step`): it reads the agent's conversation, converts it to the provider's format (Chat Completions or Responses), streams the reply, and yields it as text, thinking and tool-call chunks. The agent type is recorded when it is spawned, so a step of one of these agents is never sent to Claude: a failure ends the step with the reason instead.

- **Checks.** A worker task may carry a ```` ```checks ```` fenced block, one command a line. On every `submit` the plugin runs each command, exactly as written, as the worker's own Bash call (so your allow rules and auto mode judge it as they would the command typed by hand), stops at the first that fails, and refuses the submission with its output; the implementer must fix it before a review round starts. Pass or fail is Claude Code's own result for the call, not a model's account, and the final report leads with it. A check your permissions refuse is reported as such, so give the commands an allow rule.
- **Worker loop.** The worker is one agent, so it runs, shows and steers like any other. Two tools the plugin serves itself, `submit` and `verdict`, move it between phases; each phase is read back from the transcript, so a reload loses nothing. The reviewer phase is sent the task, the implementer's report and earlier rounds' findings, then only its own work, so it judges the change rather than the implementer's account of it; it cannot call Edit or Write. The implementer phase sees each finished review only as the findings returned by its `submit`. Once the loop settles, the plugin delivers the report itself, with no model request. A message sent with `SendMessage` reaches whichever phase is running, and is kept for the implementer if it arrives during a review. A report the worker gives without a settled loop (it stopped to ask a question, say) is marked as not reviewed.
- **Context.** The plugin keeps each agent's context under `compactAt` (and 80% of the model's window) itself: past it, the agent's own model folds the older messages into a rolling summary, and the provider is sent the task message, that summary and the recent messages verbatim. The summary is stored per agent, so it survives a plugin reload or a resumed session. Claude Code's own compaction, which would summarise with a Claude model, is left at the full window as a last resort and is not reached in normal use; if it is reached and no other plugin bypasses compaction hooks, the agent's own model does that summary too.

- **Auto mode.** Auto mode's server classifier judges a call by the model request that produced it, and these agents' requests never reach Anthropic, so it gives no verdict. A call it could not judge is run again as the agent's own call, where Claude Code's local classifier judges it from the agent's conversation, and the agents' reports go through that same review, so they reach the caller without an "unreviewed" warning. Nothing runs without a verdict unless you turn `judgeCalls` off. Each judgement is a small Claude request, billed as Claude Code bills classifier calls on your plan, and the status line counts them. Allow rules for the commands the agents run most (builds, tests, formatters) let those calls skip the classifier and run sooner; in `default` or `acceptEdits` mode no classifier runs.
- **Failures.** A transient failure before any output is retried. A stream cut mid-response keeps what arrived and still runs the tool calls it began, with a note saying the response was cut short. An expired key, a missing subscription or a reached usage limit (with its reset time) is named in the agent's output.
- **Allowance.** The status line shows your OpenCode Go 5-hour, weekly and monthly usage while these agents work, and a toast warns once if requests start being billed to your pay-as-you-go balance.
- **Requests.** Each carries a stable `x-opencode-session` (the agent's id) and the plugin's own user agent, as OpenCode Go asks of coding agents. With `curl`, the key reaches curl through its environment and the body through stdin, never its command line.
- **Reasoning.** Each model's reasoning is replayed to it within a run, as both providers recommend.

## Limits

- Claude Code does not give plugins its built-in tools' input schemas, so `hooks/roles.ts` carries them; a Claude Code release that changes Read, Edit, Write or Bash needs that table updated.
- Thinking is shown live but not kept in the transcript, and the replayed reasoning does not survive a resumed session (the model continues without it).
- Claude Code labels these agents' steps with their nominal model (Haiku) in transcripts, with the provider's token counts, so it can track their context size. No Claude request is made for them (their message ids start `msg_hook_`), and `/cost` leaves them out: Haiku usage it shows comes from Claude Code itself, such as auto mode's classifier. Tools that total a session's transcripts by model will count these steps as Haiku.
- A review that approves is still a model's judgement: two models can share a blind spot, so the worker's report narrows what your main model checks but does not replace it on code where a mistake is costly.
- The worker's review phase has no rolling summary; a review that outgrows the reviewer model's window fails with the provider's error.
- With `reviewerGuard: checks`, a change another agent or a person makes while the reviewer runs is reported as well; the warning says so.
- The plugin uses Claude Code's hooks API (2.1.332 or later), parts of which are marked experimental.
- OpenCode Go prices some models by time of day; check its pricing page for the models you choose.

## Development

`claude plugin validate .` and `claude plugin test .` (the conversion, catalog, loop and guard logic, and the hooks against a mocked engine). Claude Code writes the hooks API's type declarations to `.claude-plugin/types/` when it loads the plugin from a folder; `tsconfig.json` points there.
