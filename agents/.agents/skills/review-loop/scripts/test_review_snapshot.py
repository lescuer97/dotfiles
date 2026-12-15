import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().with_name('review_snapshot.py')


class SnapshotTests(unittest.TestCase):
    def git(self, *args):
        return subprocess.check_output(['git', *args], cwd=self.repo)

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = Path(tmp.name)
        self.git('init', '-q', '-b', 'main')
        for k, v in [('user.email', 'test@example.invalid'), ('user.name', 'Test'),
                     ('commit.gpgsign', 'false'), ('core.hooksPath', '/dev/null')]:
            self.git('config', k, v)
        self.file = self.repo / 'code'
        self.file.write_text('base\n')
        self.git('add', '.')
        self.git('commit', '-qm', 'base')
        self.git('branch', 'feature')
        (self.repo / 'upstream').write_text('only on main')
        self.git('add', '.')
        self.git('commit', '-qm', 'upstream')
        self.git('switch', '-q', 'feature')
        self.file.write_text('feature\n')
        self.git('commit', '-qam', 'feature')

    def run_helper(self, *args, fail=False):
        p = subprocess.run([sys.executable, SCRIPT, *args], cwd=self.repo, capture_output=True, text=True)
        self.assertEqual(p.returncode != 0, fail, p.stderr)
        return p.stdout

    def snapshot(self, *args):
        path = Path(self.run_helper(*args).splitlines()[-1])
        self.assertTrue(path.name.startswith('pi-review-'))
        self.addCleanup(shutil.rmtree, path)
        self.assertEqual(path.stat().st_mode & 0o077, 0)
        return path

    def test_comparisons(self):
        for target in ['main', 'main...feature', 'HEAD~1', self.git('rev-parse', 'main').decode().strip()]:
            out = self.snapshot(target)
            patch = (out / 'changes.patch').read_text()
            self.assertNotIn('upstream', patch)
            self.assertIn('+feature', patch)
            self.run_helper('--check', out)

    def test_invalid_empty(self):
        for target in ['does-not-exist', 'HEAD', 'main...main']:
            self.run_helper(target, fail=True)

    def test_stale_base(self):
        out = self.snapshot('main')
        self.git('branch', '-f', 'main', 'HEAD~1')
        self.run_helper('--check', out, fail=True)

    def test_local(self):
        self.file.write_text('staged\n')
        self.git('add', 'code')
        self.file.write_text('live\n')
        (self.repo / 'new file').write_text('added\n')
        (self.repo / 'unrelated').write_text('not reviewed')
        before = self.git('diff', '--cached')
        out = self.snapshot('--local', '--include', 'new file')
        patch = (out / 'changes.patch').read_text()
        self.assertIn('+live', patch)
        self.assertIn('+added', patch)
        self.assertNotIn('unrelated', patch)
        self.run_helper('--check', out)
        self.assertEqual(before, self.git('diff', '--cached'))
        self.file.write_text('fixed\n')
        self.run_helper('--check', out, fail=True)
        self.run_helper('--local', '--include', '../other', fail=True)

    def test_two_rounds(self):
        first = self.snapshot('main')
        self.file.write_text('feature\nfix\n')
        second = self.snapshot('main', '--local', '--since', first)
        self.assertIn('+feature', (second / 'changes.patch').read_text())
        self.assertEqual((second / 'fixes.numstat').read_text(), '1\t0\tcode\n')
        self.assertEqual(json.loads((first / 'snapshot.json').read_text())['head'], self.git('rev-parse', 'HEAD').decode().strip())


if __name__ == '__main__':
    unittest.main()
