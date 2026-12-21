import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


WP = Path(__file__).resolve().parents[1] / "codex" / ".local" / "bin" / "wp"
SLUG = "example"
PLAN = """# Example plan

Deliver two independent changes and a follow-up that uses the first.

## WP1 — Change the first file

- [ ] T1 — Update a.txt.
  - Done when: a.txt contains the new value.
- [ ] T2 — Create a second file.
  - Blocked by: T1
  - Done when: new.txt is present.

## WP2 — Change the second file

- [ ] T3 — Update b.txt.
  - Done when: b.txt contains the new value.

## WP3 — Use the first change

- [ ] T4 — Read the new first file.
  - Blocked by: T2
  - Done when: new.txt is present at the starting revision.
"""


class WorkPackageTests(unittest.TestCase):
    def setUp(self):
        fixture = tempfile.TemporaryDirectory()
        self.addCleanup(fixture.cleanup)
        self.repo = Path(fixture.name).resolve() / "project"
        self.repo.mkdir()
        self.env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
        self.env.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1")
        self.git("init", "-b", "main")
        self.git("config", "user.name", "WP Test")
        self.git("config", "user.email", "wp-test@example.invalid")
        (self.repo / "a.txt").write_text("original a\n")
        (self.repo / "b.txt").write_text("original b\n")
        self.git("add", ".")
        self.git("commit", "-m", "Initial files")
        self.base = self.git("rev-parse", "HEAD")
        # The plan is local to the original checkout, as in the to-plan workflow.
        self.plan = self.repo / ".scratch" / SLUG / "README.md"
        self.plan.parent.mkdir(parents=True)
        self.plan.write_text(PLAN)

    def run_command(self, command, cwd=None, input=None):
        return subprocess.run(command, cwd=cwd or self.repo, env=self.env,
                              input=input, text=True, capture_output=True)

    def git(self, *args, cwd=None):
        result = self.run_command(["git", *args], cwd=cwd)
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout.strip()

    def wp(self, *args, cwd=None, proposal=None, succeeds=True):
        result = self.run_command([sys.executable, str(WP), *args], cwd=cwd,
                                  input=json.dumps(proposal) if proposal is not None else None)
        if succeeds:
            self.assertEqual(result.returncode, 0, result.stderr)
        else:
            self.assertNotEqual(result.returncode, 0, result.stdout)
        return result

    def start(self, package):
        return Path(self.wp("start", SLUG, package).stdout.strip())

    def change_first_package(self):
        worktree = self.start("WP1")
        (worktree / "a.txt").write_text("changed a\n")
        (worktree / "new.txt").write_text("new file\n")
        return worktree

    def proposal(self):
        return {
            "simplify": "Checked for redundant changes",
            "checks": {"T1": "Checked a.txt", "T2": "Checked new.txt"},
            "commits": [
                {"subject": "Update first file", "files": ["a.txt"]},
                {"subject": "Add new file", "files": ["new.txt"]},
            ],
        }

    def propose(self, worktree):
        result = self.wp("propose", cwd=worktree, proposal=self.proposal())
        self.assertRegex(result.stdout, r"!wp commit [0-9a-f]{16}\b")
        return result.stdout.split("!wp commit ")[-1].split()[0]

    def assert_uncommitted(self, worktree):
        self.assertEqual(self.git("rev-parse", "HEAD", cwd=worktree), self.base)
        self.assertEqual(self.git("diff", "--cached", "--name-only", cwd=worktree), "")

    def test_run_opens_one_coordinator_for_ready_packages(self):
        codex = self.repo.parent / "codex"
        codex.write_text('#!/bin/sh\nprintf "%s\\n" "$@"\n')
        codex.chmod(0o700)
        self.env["PATH"] = f"{codex.parent}:{self.env['PATH']}"
        result = self.wp("run", SLUG, "WP1", "WP3", "WP2", "WP1")
        self.assertIn("Blocked by WP1", result.stderr)
        self.assertEqual(result.stdout.splitlines(), [
            "--add-dir", str(self.start("WP1")), "--add-dir", str(self.start("WP2")),
            "$work-packages example WP1 WP2",
        ])
        self.wp("show", SLUG, "WP3", succeeds=False)

    def test_rejects_bad_plans_before_creating_worktrees(self):
        for plan in [PLAN.replace("T4 —", "T1 —"), PLAN.replace("by: T2", "by: T9"),
                     PLAN.replace("  - Done when: new.txt is present.", ""),
                     PLAN.replace("by: T1", "by: T4")]:
            self.plan.write_text(plan)
            self.wp("start", SLUG, "WP1", succeeds=False)
            self.assertEqual(self.git("branch", "--list", "codex/*"), "")

    def test_isolation_dependencies_reopen_and_ordered_commits(self):
        blocked = self.wp("start", SLUG, "WP3", succeeds=False)
        self.assertIn("Blocked by WP1", blocked.stderr)
        first = self.change_first_package()
        second = self.start("WP2")
        self.assertNotEqual(first, second)
        for path, package in [(first, "WP1"), (second, "WP2")]:
            self.assertEqual(self.git("branch", "--show-current", cwd=path), f"codex/{SLUG}/{package}")
            self.assertEqual(self.git("rev-parse", "HEAD", cwd=path), self.base)
        self.assertEqual((second / "a.txt").read_text(), "original a\n")
        self.assertEqual((self.repo / "a.txt").read_text(), "original a\n")
        self.assertFalse((second / "new.txt").exists())
        self.assertFalse((self.repo / "new.txt").exists())
        (second / "b.txt").write_text("changed b\n")
        self.assertEqual((first / "b.txt").read_text(), "original b\n")
        self.assertEqual(self.start("WP1"), first)
        self.assertEqual((first / "new.txt").read_text(), "new file\n")
        token = self.propose(first)
        self.assert_uncommitted(first)
        self.wp("start", SLUG, "WP3", succeeds=False)
        self.wp("commit", token, SLUG, "WP1")
        self.wp("start", SLUG, "WP1", succeeds=False)
        self.assertEqual(self.wp("show", SLUG, "WP1").stdout.strip(), str(first))
        self.assertEqual(self.git("log", "--reverse", "--format=%s", f"{self.base}..HEAD", cwd=first),
                         "Update first file\nAdd new file")
        self.assertEqual(self.git("diff", "--name-only", "HEAD~2", "HEAD~1", cwd=first), "a.txt")
        self.assertEqual(self.git("diff", "--name-only", "HEAD~1", "HEAD", cwd=first), "new.txt")
        self.assertEqual(self.git("status", "--porcelain", cwd=first), "")
        self.wp("start", SLUG, "WP3", succeeds=False)
        self.git("merge", "--ff-only", f"codex/{SLUG}/WP1")
        third = self.start("WP3")
        self.assertEqual(self.git("rev-parse", "HEAD", cwd=third), self.git("rev-parse", "HEAD"))
        self.assertEqual((third / "new.txt").read_text(), "new file\n")
        self.assertEqual(self.start("WP2"), second)
        self.assertEqual((second / "b.txt").read_text(), "changed b\n")
        self.assertEqual(self.git("rev-parse", "HEAD", cwd=second), self.base)

    def test_proposal_requires_complete_evidence_and_file_partition(self):
        worktree = self.change_first_package()
        incomplete_checks = self.proposal()
        del incomplete_checks["checks"]["T2"]
        incomplete_files = self.proposal()
        incomplete_files["commits"].pop()
        duplicate_files = self.proposal()
        duplicate_files["commits"][1]["files"].append("a.txt")
        no_simplification = self.proposal()
        no_simplification["simplify"] = " "
        for proposal in (incomplete_checks, incomplete_files, duplicate_files, no_simplification):
            with self.subTest(proposal=proposal):
                self.wp("propose", cwd=worktree, proposal=proposal, succeeds=False)
                self.assert_uncommitted(worktree)
        self.git("add", "a.txt", cwd=worktree)
        self.wp("propose", cwd=worktree, proposal=self.proposal(), succeeds=False)
        self.assertEqual(self.git("diff", "--cached", "--name-only", cwd=worktree), "a.txt")

    def test_approval_stales_on_contents_or_plan_changes(self):
        worktree = self.change_first_package()
        token = self.propose(worktree)
        (worktree / "new.txt").write_text("changed since review\n")
        stale = self.wp("commit", token, cwd=worktree, succeeds=False)
        self.assertIn("Stale approval", stale.stderr)
        self.assert_uncommitted(worktree)
        revised_token = self.propose(worktree)
        self.assertNotEqual(token, revised_token)
        self.plan.write_text(PLAN.replace("Create a second file", "Create a new file"))
        stale = self.wp("commit", revised_token, cwd=worktree, succeeds=False)
        self.assertIn("Stale approval", stale.stderr)
        self.assert_uncommitted(worktree)
        final_token = self.propose(worktree)
        self.assertNotEqual(revised_token, final_token)
        self.wp("commit", revised_token, cwd=worktree, succeeds=False)
        self.assert_uncommitted(worktree)
        self.wp("commit", final_token, cwd=worktree)
        self.assertEqual(self.git("show", "HEAD:new.txt", cwd=worktree), "changed since review")
        self.assertEqual(self.git("status", "--porcelain", cwd=worktree), "")


if __name__ == "__main__":
    unittest.main()
