import os
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import oca  # noqa: E402


def sh(cwd, *argv):
    return subprocess.run(argv, cwd=cwd, check=True, capture_output=True, text=True).stdout


class Parsing(unittest.TestCase):
    def test_checks_block(self):
        task = 'Do it.\n```checks\ncargo build --locked\n# a comment\n\n  cargo test -p x  \n```\nmore'
        self.assertEqual(oca.checks_of(task), ['cargo build --locked', 'cargo test -p x'])
        self.assertEqual(oca.checks_of('no block'), [])

    def test_verdict_is_the_last_line_that_says_one(self):
        self.assertEqual(oca.verdict_of('1. bug\nVERDICT: CHANGES'), 'CHANGES')
        self.assertEqual(oca.verdict_of('earlier VERDICT: CHANGES text\n**VERDICT: approve**'), 'APPROVE')
        self.assertIsNone(oca.verdict_of('looks fine'))

    def test_model_ids(self):
        self.assertEqual(oca.model_id('deepseek-v4.1-flash', 'max'), 'opencode-go/deepseek-v4.1-flash#max')
        self.assertEqual(oca.model_id('opencode/muse-spark-1.3', ''), 'opencode/muse-spark-1.3')

    def test_policy_denies_pushes_and_read_only_roles_cannot_edit(self):
        bash = oca.policy(False)['permission']['bash']
        self.assertEqual(bash['*'], 'allow')
        self.assertEqual(bash['*git push*'], 'deny')
        self.assertEqual(oca.policy(False)['permission']['edit'], 'deny')
        self.assertEqual(oca.policy(True)['permission']['edit'], 'allow')

    def test_sandbox_profile_quotes_paths(self):
        profile = oca.sandbox_profile('/tmp/we"ird')
        self.assertIn('(subpath "/private/tmp/we\\"ird")', profile)
        self.assertIn('.ssh")', profile)


@unittest.skipUnless(sys.platform == 'darwin', 'the sandbox is macOS only')
class Sandbox(unittest.TestCase):
    def test_writes_outside_the_copy_are_refused(self):
        with tempfile.TemporaryDirectory(dir=os.path.expanduser('~')) as outside, tempfile.TemporaryDirectory() as tree:
            inside = subprocess.run(oca.sandboxed(['/bin/sh', '-c', 'echo ok > in.txt'], tree), cwd=tree)
            escape = subprocess.run(oca.sandboxed(['/bin/sh', '-c', 'echo no > %s/out.txt' % outside], tree),
                                    cwd=tree, capture_output=True)
            self.assertEqual(inside.returncode, 0)
            self.assertNotEqual(escape.returncode, 0)
            self.assertFalse(os.path.exists(os.path.join(outside, 'out.txt')))


class CopyAndLand(unittest.TestCase):
    def test_copy_carries_uncommitted_work_and_the_patch_lands(self):
        with tempfile.TemporaryDirectory() as home:
            oca.STATE_ROOT = os.path.join(home, 'state')
            repo = os.path.realpath(os.path.join(home, 'repo'))
            os.makedirs(repo)
            sh(repo, 'git', 'init', '-q')
            sh(repo, 'git', '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'empty')
            with open(os.path.join(repo, 'a.txt'), 'w') as f:
                f.write('one\n')
            sh(repo, 'git', 'add', 'a.txt')
            sh(repo, 'git', '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'a')
            with open(os.path.join(repo, 'a.txt'), 'a') as f:
                f.write('wip\n')  # uncommitted
            with open(os.path.join(repo, 'new.txt'), 'w') as f:
                f.write('untracked\n')

            run = oca.Run(repo, 't1')
            run.snapshot()
            run.state['role'] = 'worker'
            run.save()
            self.assertEqual(open(os.path.join(run.tree, 'a.txt')).read(), 'one\nwip\n')
            self.assertTrue(os.path.exists(os.path.join(run.tree, 'new.txt')))
            self.assertEqual(sh(repo, 'git', 'status', '--porcelain'), ' M a.txt\n?? new.txt\n')  # untouched

            with open(os.path.join(run.tree, 'a.txt'), 'a') as f:
                f.write('agent\n')
            with open(os.path.join(run.tree, 'made.txt'), 'w') as f:
                f.write('by agent\n')
            path, diff, stat = run.patch()
            self.assertIn('+agent', diff)
            self.assertNotIn('+wip', diff)  # the user's own work is the base, not part of the change
            self.assertIn('made.txt', stat)

            cwd = os.getcwd()
            os.chdir(repo)
            try:
                oca.command_land(type('A', (), {'name': 't1'}))
                with self.assertRaises(oca.Failure):
                    oca.Run(repo, 't1').snapshot()  # the name is taken until cleaned
                oca.command_clean(type('A', (), {'name': 't1', 'all': False}))
            finally:
                os.chdir(cwd)
            self.assertEqual(open(os.path.join(repo, 'a.txt')).read(), 'one\nwip\nagent\n')
            self.assertEqual(open(os.path.join(repo, 'made.txt')).read(), 'by agent\n')
            self.assertFalse(os.path.exists(run.dir))


if __name__ == '__main__':
    unittest.main()
