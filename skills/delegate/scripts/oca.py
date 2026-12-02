#!/usr/bin/env python3
"""Run OpenCode agents on a task in a copy of the repository.

The copy holds HEAD plus uncommitted and untracked files. OpenCode runs there with a permission
policy and, on macOS, a sandbox that allows writes only inside the copy and the tool caches.
The result is a patch that `land` applies to the working tree.

  oca.py run worker|implementer|investigator|reviewer [--name NAME] [--resume NAME] < task.md
  oca.py land NAME     apply the run's patch to the working tree
  oca.py clean NAME    delete the run's copy (or --all)
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time

DEFAULTS = {
    'implementerModel': 'deepseek-v4.1-flash',
    'implementerEffort': 'max',
    'reviewerModel': 'muse-spark-1.3-contributor',
    'reviewerEffort': 'xhigh',
    'maxRounds': 3,
}

# Refused by OpenCode before they run. The sandbox already stops writes outside the copy; these
# cover what it cannot: reaching other machines, publishing, and privilege escalation.
DENIED_COMMANDS = [
    'sudo *', '*| sudo *', '*&& sudo *', 'su *', 'doas *',
    '*git push*', 'gh *', '*&& gh *', '*; gh *',
    'ssh *', '*&& ssh *', 'scp *', 'sftp *', '*rsync * *:*', 'nc *', 'ncat *', 'telnet *',
    '*npm publish*', '*pnpm publish*', '*yarn publish*', '*cargo publish*', '*twine upload*', '*gem push*',
    '*curl *|*sh*', '*wget *|*sh*', '*curl * -d *', '*curl * --data*', '*curl * -F *', '*curl * --form*',
    '*curl * -T *', '*curl * --upload-file*', '*curl * -X POST*', '*curl * -X PUT*',
]

# Home-relative folders the sandbox lets OpenCode and build tools write to.
WRITABLE_HOME = ['.local/share/opencode', '.local/state/opencode', '.config/opencode', '.cache', '.cargo',
                 '.rustup', '.npm', '.bun', '.pnpm-store', 'go', 'Library/Caches', '.gradle', '.m2']
# Home-relative folders no run may read: credentials an agent could leak over the network.
SECRET_HOME = ['.ssh', '.aws', '.gnupg', '.config/gh', '.netrc', '.docker', '.kube', '.config/gcloud',
               'Library/Keychains', '.password-store']

STATE_ROOT = os.path.join(os.path.expanduser('~'), '.cache', 'opencode-agents')
CHECK_TIMEOUT = 1800
SHOWN = 3000  # characters of an agent's report the summary keeps; the full text is saved beside it

IMPLEMENT = """You are implementing one task in {tree}, a private copy of the project; nothing outside it is yours to change.
Make the change the task asks for, as small as it can be while complete, following the project's own instructions (AGENTS.md, CLAUDE.md).
Run the task's checks yourself before you finish. Do not commit or push.
If the task is ambiguous, needs a decision it does not make, or you are blocked, change nothing and say so instead of guessing.
End with a short report: what you changed (files), how you verified it, anything left open.

The task:

{task}"""

FIX_CHECKS = """These checks fail on your change (run by the harness, exit code and last lines of output):

{checks}

Fix the cause, run them again, then report as before."""

FIX_REVIEW = """A reviewer read your change and asks for changes:

{findings}

Checks as the harness ran them:

{checks}

Address each finding (where you are sure one is wrong, say why), run the checks again, then report as before."""

REVIEW = """You review a change another engineer made in {tree}, a private copy of the project. You cannot edit files; you may run commands.
See the change with `git diff {base}` (new files included). The task it implements:

{task}

Checks as the harness ran them on the change:

{checks}

Look for bugs, missed requirements, broken callers, unhandled edge cases, and tests the task asked for but that are missing. Ignore style.
Answer with numbered findings, each with file:line and why it matters, then end with exactly one line:
VERDICT: APPROVE   (nothing blocking)
VERDICT: CHANGES   (at least one finding must be fixed)"""

REREVIEW = """The engineer revised the change (still `git diff {base}`). Their report:

{report}

Checks as the harness ran them now:

{checks}

Review again: confirm your earlier findings are fixed and look for new problems. End with exactly one VERDICT line as before."""

INVESTIGATE = """You investigate a question about the project in {tree}, a private copy of it. You cannot edit files; you may run commands (builds, tests, scripts).

{task}

Answer with: the answer; file:line evidence; a reproduction command and its output when it applies; your confidence; the fix direction; what you did not check."""

REVIEW_ONLY = """You review the uncommitted change in {tree}, a private copy of the project: see it with `git diff {base}` (new files included). You cannot edit files; you may run commands.

{task}

Answer with numbered findings, each with file:line and why it matters, then end with exactly one line:
VERDICT: APPROVE   or   VERDICT: CHANGES"""


class Failure(Exception):
    pass


def settings():
    try:
        with open(os.path.expanduser('~/.claude/settings.json')) as f:
            configs = json.load(f).get('pluginConfigs', {})
    except (OSError, ValueError):
        configs = {}
    options = next((v.get('options', {}) for k, v in configs.items() if k.split('@')[0] == 'opencode-agents'), {})
    merged = {k: options.get(k, v) for k, v in DEFAULTS.items()}
    merged['maxRounds'] = max(1, min(10, int(merged['maxRounds'])))
    return merged


def model_id(model, effort):
    name = model if '/' in model else 'opencode-go/' + model
    return '%s#%s' % (name, effort) if effort else name


def policy(may_edit):
    return {
        'permission': {
            'edit': 'allow' if may_edit else 'deny',
            'external_directory': 'deny',
            'bash': dict([('*', 'allow')] + [(p, 'deny') for p in DENIED_COMMANDS]),
        }
    }


def sandbox_profile(tree):
    home = os.path.expanduser('~')
    quote = lambda p: '(subpath "%s")' % os.path.realpath(p).replace('\\', '\\\\').replace('"', '\\"')
    writable = [tree, '/private/tmp', '/private/var/folders', '/dev'] + [os.path.join(home, p) for p in WRITABLE_HOME]
    secret = [os.path.join(home, p) for p in SECRET_HOME]
    return ('(version 1)(allow default)'
            '(deny file-write* (require-not (require-any %s)))'
            '(deny file-read* %s)') % (' '.join(map(quote, writable)), ' '.join(map(quote, secret)))


def sandboxed(argv, tree):
    # shortcut: macOS only (sandbox-exec); elsewhere the run relies on OpenCode's policy alone, add bwrap for Linux when needed.
    if sys.platform == 'darwin' and shutil.which('sandbox-exec'):
        return ['sandbox-exec', '-p', sandbox_profile(tree)] + argv
    return argv


def git(cwd, *args, check=True):
    done = subprocess.run(['git', '-C', cwd] + list(args), capture_output=True, text=True)
    if check and done.returncode != 0:
        raise Failure('git %s failed: %s' % (' '.join(args), done.stderr.strip()[-500:]))
    return done.stdout.strip()


def checks_of(task):
    """The commands in the task's ```checks block, one per line; lines starting with # are comments."""
    match = re.search(r'```checks[ \t]*\n(.*?)```', task, re.S)
    if not match:
        return []
    lines = (line.strip() for line in match.group(1).splitlines())
    return [line for line in lines if line and not line.startswith('#')]


def verdict_of(text):
    found = re.findall(r'^\W*VERDICT:\s*(APPROVE|CHANGES)\b', text, re.M | re.I)
    return found[-1].upper() if found else None


class Run:
    def __init__(self, repo, name):
        self.repo = repo
        slug = re.sub(r'[^A-Za-z0-9_.-]', '-', os.path.basename(repo)) + '-' + hashlib.sha1(repo.encode()).hexdigest()[:8]
        self.dir = os.path.join(STATE_ROOT, slug, name)
        self.tree = os.path.join(self.dir, 'tree')
        self.name = name
        self.state = {}
        self.tokens = {'input': 0, 'output': 0, 'cache': 0}

    def load(self):
        try:
            with open(os.path.join(self.dir, 'state.json')) as f:
                self.state = json.load(f)
        except (OSError, ValueError):
            raise Failure('no run named %r for this repository (looked in %s)' % (self.name, self.dir))

    def save(self):
        with open(os.path.join(self.dir, 'state.json'), 'w') as f:
            json.dump(self.state, f, indent=2)

    def snapshot(self):
        """A private copy holding HEAD plus the working tree's tracked and untracked changes, committed as its base."""
        if os.path.exists(self.dir):
            raise Failure('a run named %r already exists: pick another --name, --resume it, or clean it' % self.name)
        head = git(self.repo, 'rev-parse', 'HEAD')
        wip = git(self.repo, 'stash', 'create') or head  # a commit of tracked changes; the working tree is untouched
        os.makedirs(self.dir)
        subprocess.run(['git', 'clone', '--shared', '--no-checkout', '-q', self.repo, self.tree], check=True, capture_output=True)
        git(self.tree, 'checkout', '-q', '--detach', wip)
        untracked = git(self.repo, 'ls-files', '-z', '--others', '--exclude-standard').split('\0')
        for path in filter(None, untracked):
            target = os.path.join(self.tree, path)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            shutil.copy2(os.path.join(self.repo, path), target, follow_symlinks=False)
        git(self.tree, 'add', '-A')
        git(self.tree, '-c', 'user.name=opencode-agents', '-c', 'user.email=opencode-agents@localhost',
            'commit', '-q', '--allow-empty', '--no-verify', '-m', 'opencode-agents snapshot')
        self.state.update(head=head, base=git(self.tree, 'rev-parse', 'HEAD'), sessions={})

    def agent(self, key, model, effort, prompt, may_edit):
        """One OpenCode turn in the copy; continues the session stored under `key`. Returns the final answer."""
        argv = ['opencode', 'run', '--standalone', '--format', 'json', '--auto', '-m', model_id(model, effort)]
        session = self.state['sessions'].get(key)
        if session:
            argv += ['-s', session]
        argv.append(prompt)
        # OpenCode takes its directory from PWD, which cwd= alone leaves pointing at the caller's.
        env = dict(os.environ, PWD=self.tree, OPENCODE_CONFIG_CONTENT=json.dumps(policy(may_edit)))
        texts, errors = [], []
        with open(os.path.join(self.dir, key + '.jsonl'), 'a') as log:
            proc = subprocess.Popen(sandboxed(argv, self.tree), cwd=self.tree, env=env, stdin=subprocess.DEVNULL,
                                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
            for line in proc.stdout:
                log.write(line)
                try:
                    event = json.loads(line)
                except ValueError:
                    errors.append(line.strip())
                    continue
                part = event.get('part') or {}
                if event.get('sessionID', '').startswith('ses'):
                    self.state['sessions'][key] = event['sessionID']
                if event.get('type') == 'tool_use':
                    texts = []  # the answer is the text after the last tool call
                elif event.get('type') == 'text' and part.get('text'):
                    texts.append(part['text'])
                elif event.get('type') == 'error':
                    errors.append(json.dumps(event.get('error'))[:500])
                elif event.get('type') == 'step_finish':
                    tokens = part.get('tokens') or {}
                    self.tokens['input'] += tokens.get('input', 0)
                    self.tokens['output'] += tokens.get('output', 0) + tokens.get('reasoning', 0)
                    self.tokens['cache'] += (tokens.get('cache') or {}).get('read', 0)
            code = proc.wait()
        self.save()
        answer = '\n'.join(texts).strip()
        if not answer:
            raise Failure('%s (%s) gave no answer (exit %s): %s' % (key, model, code, ' | '.join(errors[-3:]) or 'no output'))
        with open(os.path.join(self.dir, key + '.md'), 'w') as f:
            f.write(answer)
        return answer

    def checks(self, commands):
        results = []
        for command in commands:
            progress('check: ' + command)
            try:
                done = subprocess.run(sandboxed(['/bin/sh', '-c', command], self.tree), cwd=self.tree,
                                      capture_output=True, text=True, timeout=CHECK_TIMEOUT)
                code, output = done.returncode, done.stdout + done.stderr
            except subprocess.TimeoutExpired:
                code, output = 'timeout', 'killed after %d s' % CHECK_TIMEOUT
            results.append((command, code, '\n'.join(output.rstrip().splitlines()[-25:])))
        return results

    def patch(self):
        git(self.tree, 'add', '-A')  # new files count; reset afterwards so the agent's view stays as it left it
        diff = git(self.tree, 'diff', '--cached', '--binary', self.state['base'])
        stat = git(self.tree, 'diff', '--cached', '--stat', self.state['base'])
        git(self.tree, 'reset', '-q')
        path = os.path.join(self.dir, 'change.patch')
        with open(path, 'w') as f:
            f.write(diff + ('\n' if diff else ''))
        return path, diff, stat


def progress(message):
    print('[opencode-agents %s] %s' % (time.strftime('%H:%M:%S'), message), file=sys.stderr, flush=True)


def shown(text):
    return text if len(text) <= SHOWN else text[:SHOWN] + '\n[… cut; full text in the run folder]'


def checks_text(results):
    if not results:
        return '(the task names no checks)'
    return '\n'.join('- exit %s: %s%s' % (code, command, '' if code == 0 else '\n' + indent(output)) for command, code, output in results)


def indent(text):
    return '\n'.join('    ' + line for line in text.splitlines())


def work(run, cfg, task, rounds, review, resumed):
    """Implement, run the checks, review; repeat until approved or out of rounds."""
    commands = checks_of(task if not resumed else run.state.get('task', '') + '\n' + task)
    report, findings, results, verdict = '', '', [], None
    for round_no in range(1, rounds + 1):
        if round_no == 1:
            prompt = task if resumed else IMPLEMENT.format(tree=run.tree, task=task)
        elif verdict is None:
            prompt = FIX_CHECKS.format(checks=checks_text(results))
        else:
            prompt = FIX_REVIEW.format(findings=findings, checks=checks_text(results))
        progress('round %d: implementing with %s' % (round_no, cfg['implementerModel']))
        report = run.agent('implementer', cfg['implementerModel'], cfg['implementerEffort'], prompt, True)
        results = run.checks(commands)
        failing = [r for r in results if r[1] != 0]
        if not review:
            break
        if failing and round_no < rounds:
            verdict = None
            continue
        progress('round %d: reviewing with %s' % (round_no, cfg['reviewerModel']))
        first = 'reviewer' not in run.state['sessions']
        prompt = (REVIEW.format(tree=run.tree, base=run.state['base'], task=run.state['task'], checks=checks_text(results)) if first
                  else REREVIEW.format(base=run.state['base'], report=report, checks=checks_text(results)))
        findings = run.agent('reviewer', cfg['reviewerModel'], cfg['reviewerEffort'], prompt, False)
        verdict = verdict_of(findings) or 'CHANGES'
        if verdict == 'APPROVE' and not failing:
            return 'APPROVED in round %d' % round_no, report, '', results
    failing = [r for r in results if r[1] != 0]
    if not review:
        return ('CHECKS FAILING' if failing else 'DONE (not reviewed)'), report, '', results
    return 'NOT APPROVED after %d rounds' % rounds, report, findings, results


def command_run(args):
    repo = git(os.getcwd(), 'rev-parse', '--show-toplevel')
    task = sys.stdin.read().strip()
    if not task:
        raise Failure('no task: pass it on standard input (a heredoc)')
    cfg = settings()
    name = args.resume or args.name or '%s-%s' % (args.role, time.strftime('%m%d-%H%M%S'))
    run = Run(repo, name)
    if args.resume:
        run.load()
        if run.state.get('role') != args.role:
            raise Failure('run %r is a %s, not a %s' % (name, run.state.get('role'), args.role))
    else:
        run.snapshot()
        run.state.update(role=args.role, task=task)
        run.save()
    progress('run %s in %s' % (name, run.tree))
    me = os.path.realpath(sys.argv[0])
    lines = []
    if args.role in ('investigator', 'reviewer'):
        template = INVESTIGATE if args.role == 'investigator' else REVIEW_ONLY
        prompt = task if args.resume else template.format(tree=run.tree, base=run.state['head'], task=task)
        answer = run.agent(args.role, cfg['reviewerModel'], cfg['reviewerEffort'], prompt, False)
        verdict = verdict_of(answer) if args.role == 'reviewer' else None
        lines += ['# opencode-agents %s `%s`%s' % (args.role, name, ': ' + verdict if verdict else ''), '', shown(answer)]
        footer = ['Follow up: same command with --resume %s. Discard: python3 %s clean %s' % (name, me, name)]
    else:
        status, report, findings, results = work(run, cfg, task, cfg['maxRounds'] if args.role == 'worker' else 1,
                                                 args.role == 'worker', bool(args.resume))
        path, diff, stat = run.patch()
        lines += ['# opencode-agents %s `%s`: %s' % (args.role, name, status), '',
                  '## Checks (run by the harness in the copy)', checks_text(results), '',
                  '## Change', stat or '(no change)', '', '## Implementer report', shown(report)]
        if findings:
            lines += ['', '## Open review findings', shown(findings)]
        footer = ['Patch: %s' % path if diff else 'Patch: none',
                  'Land: python3 %s land %s   Discard: python3 %s clean %s' % (me, name, me, name),
                  'Follow up: same command with --resume %s and new instructions on stdin.' % name]
    lines += [''] + footer + ['OpenCode usage: %dk input (%dk cached), %dk output tokens.'
                               % (run.tokens['input'] // 1000, run.tokens['cache'] // 1000, run.tokens['output'] // 1000)]
    print('\n'.join(lines))


def command_land(args):
    repo = git(os.getcwd(), 'rev-parse', '--show-toplevel')
    run = Run(repo, args.name)
    run.load()
    path, diff, stat = run.patch()
    if not diff:
        raise Failure('run %r changed nothing' % args.name)
    done = subprocess.run(['git', '-C', repo, 'apply', '--whitespace=nowarn', path], capture_output=True, text=True)
    if done.returncode != 0:
        raise Failure('the patch does not apply to your working tree (it changed since the run started):\n%s\nPatch: %s'
                      % (done.stderr.strip()[-1500:], path))
    print(stat)
    print('Landed %s into %s (uncommitted). Discard the copy with: clean %s' % (args.name, repo, args.name))


def command_clean(args):
    repo = git(os.getcwd(), 'rev-parse', '--show-toplevel')
    if args.all:
        parent = os.path.dirname(Run(repo, 'x').dir)
        names = sorted(os.listdir(parent)) if os.path.isdir(parent) else []
    else:
        names = [args.name]
    for name in names:
        run = Run(repo, name)
        if os.path.isdir(run.dir):
            shutil.rmtree(run.dir)
            print('removed', name)


def main(argv=None):
    parser = argparse.ArgumentParser(prog='oca.py', description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest='command', required=True)
    run = sub.add_parser('run', help='run an agent on the task given on stdin')
    run.add_argument('role', choices=['worker', 'implementer', 'investigator', 'reviewer'])
    run.add_argument('--name', help='a name for the run (default: role and time)')
    run.add_argument('--resume', metavar='NAME', help="continue a run's sessions with new instructions on stdin")
    land = sub.add_parser('land', help="apply a run's patch to your working tree")
    land.add_argument('name')
    clean = sub.add_parser('clean', help="delete a run's copy")
    clean.add_argument('name', nargs='?')
    clean.add_argument('--all', action='store_true')
    args = parser.parse_args(argv)
    if args.command == 'clean' and not (args.name or args.all):
        parser.error('clean needs a NAME or --all')
    if args.command == 'run' and not shutil.which('opencode'):
        raise Failure('the opencode CLI is not on PATH: install it from https://opencode.ai and run `opencode auth login`')
    {'run': command_run, 'land': command_land, 'clean': command_clean}[args.command](args)


if __name__ == '__main__':
    try:
        main()
    except Failure as error:
        print('opencode-agents: %s' % error, file=sys.stderr)
        sys.exit(1)
