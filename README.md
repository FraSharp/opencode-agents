# opencode-agents

A Claude Code plugin that hands coding tasks to models on an [OpenCode Go](https://opencode.ai) subscription. Claude Code runs one command per task. The [OpenCode](https://opencode.ai) CLI does the work in a copy of the repository, and the command prints a short report and the path to a patch.

The agents' model requests go to OpenCode Go and their tool calls run inside OpenCode, so Claude Code sees one command and one report per task.

> The planning and the architecture are by me; everything else was written by an LLM under my direction.

## Roles

| Role | What it does | Model (default) |
|---|---|---|
| `worker` | Implements, runs the task's checks, gets a review, fixes, for up to `maxRounds` rounds | DeepSeek V4.1 Flash (`max`), then Muse Spark 1.3 Contributor (`xhigh`) |
| `implementer` | Implements and runs the checks, no review | DeepSeek V4.1 Flash |
| `investigator` | Answers a question with file:line evidence, edits nothing | Muse Spark 1.3 Contributor |
| `reviewer` | Reviews the uncommitted change in the working tree, edits nothing | Muse Spark 1.3 Contributor |

The `delegate` skill tells Claude how to write a task, run it in the background, read the report, and land or discard the change.

## Requirements

- Claude Code with plugin support.
- The OpenCode CLI, 2.x, signed in to OpenCode Go (`opencode auth login`). Check with `opencode models opencode-go`.
- Python 3.9 or later, and git.

## Install

```sh
claude plugin marketplace add FraSharp/opencode-agents
claude plugin install opencode-agents@opencode-agents --scope user
```

## Settings

Set them with `claude plugin configure opencode-agents` or in `/config`.

| Setting | Default | Meaning |
|---|---|---|
| `implementerModel` | `deepseek-v4.1-flash` | Model that makes changes. A bare id means `opencode-go/<id>`; any `provider/model` id OpenCode knows also works. |
| `implementerEffort` | `max` | Its reasoning effort (an OpenCode model variant). |
| `reviewerModel` | `muse-spark-1.3-contributor` | Model that reviews and investigates. |
| `reviewerEffort` | `xhigh` | Its reasoning effort. |
| `maxRounds` | `3` | Implement-and-review rounds a worker runs before it reports with findings still open (1-10). |

## Using the script directly

```sh
S=~/.claude/plugins/cache/opencode-agents/opencode-agents/<version>/skills/delegate/scripts/oca.py
python3 $S run worker --name fix-mean <<'TASK'
Make mean([]) return 0.0 instead of raising.
```checks
python3 -m pytest tests/test_stats.py
```
TASK
python3 $S land fix-mean     # apply the patch to the working tree, uncommitted
python3 $S clean fix-mean    # delete the copy
```

`run` prints progress on stderr and the report on stdout. `--resume NAME` continues a finished run with new instructions on stdin.

## How a run works

1. The script clones the repository into `~/.cache/opencode-agents/<repo>/<name>/tree`, using the same object store (`git clone --shared`), and adds your uncommitted and untracked files. Your working tree is not changed.
2. It runs `opencode run` there with the implementer model. After each round it runs the task's checks itself and passes failures back to the implementer.
3. For a worker, the reviewer model reads `git diff` in the copy and answers with a verdict. Requested changes go back to the implementer, for up to `maxRounds` rounds.
4. The change is saved as `change.patch` beside the copy. `land` applies it with `git apply`, which refuses if the working tree changed under it.

Each run's folder also keeps the full OpenCode event log of every agent (`implementer.jsonl`, `reviewer.jsonl`, ...) and its state, so a run can be resumed.

## Limits on what the agents can do

- **OpenCode permissions.** The script passes a permission policy through `OPENCODE_CONFIG_CONTENT`, which takes precedence over a project's `opencode.json`. Edits are allowed only for the implementer. Paths outside the copy are refused. Bash commands are allowed except `git push`, `gh`, `sudo`, `su`, `ssh`, `scp`, `sftp`, `rsync` to a host, `nc`, package publishing, `curl` uploads and piping a download into a shell. These rules match the command text, so a disguised command can get past them.
- **macOS sandbox.** On macOS, OpenCode and every check run under `sandbox-exec`. Writes are allowed only in the copy, the temp folders and tool caches (`~/.cache`, `~/.cargo`, `~/.npm`, `~/.local/share/opencode`, ...). Reading `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, `~/.netrc`, `~/.docker`, `~/.kube` and the keychains is refused. This holds whatever command the agent runs.
- **Linux.** There is no sandbox yet; only the OpenCode permission policy applies.
- **Network.** Agents can still reach the network (fetching dependencies needs it). The sandbox keeps credentials out of reach, and the policy blocks the usual upload commands.

## Development

```sh
python3 skills/delegate/scripts/test_oca.py
```

## License

MIT
