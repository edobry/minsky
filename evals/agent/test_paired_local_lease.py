"""Synthetic state belongs to the trusted process and holds the next start on uncertainty."""

from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from agent.paired_local_lease import Lease, recover, retired
from agent.paired_meter import Meter


TRIAL = '1' * 32
NEXT = '2' * 32
KEY = 'f' * 64


class LeaseTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def test_retirement_requires_revoke_and_leaves_no_late_access(self):
        with Lease(self.root, TRIAL) as first:
            first.meter.admit(KEY, 'model')
            first.meter.complete(KEY)
            self.assertFalse(retired(self.root, TRIAL))
            with self.assertRaises(ValueError):
                first.retire()
            with self.assertRaises(BlockingIOError):
                with Lease(self.root, NEXT):
                    self.fail('overlapping supervisor')
            self.assertTrue(first.revoke())
            self.assertTrue(first.retire())
        self.assertFalse(first.workspace.exists())
        self.assertTrue(retired(self.root, TRIAL))
        with self.assertRaises(ValueError):
            Meter(first.path, TRIAL).admit('e' * 64, 'nested')
        with self.assertRaises(ValueError):
            with Lease(self.root, TRIAL):
                self.fail('a consumed trial was reused')
        with Lease(self.root, NEXT) as second:
            second.revoke()
            second.retire()

    def test_an_abrupt_supervisor_exit_requires_identified_recovery(self):
        # No finally blocks or handlers run. The parent cannot use in-memory state.
        script = """
import os
from pathlib import Path
import sys
sys.path.insert(0, sys.argv[1])
from agent.paired_local_lease import Lease
with Lease(Path(sys.argv[2]), sys.argv[3]) as lease:
    lease.meter.admit(sys.argv[4], 'model')
    (lease.workspace / 'candidate').write_bytes(b'control edit\\n')
    os._exit(41)
"""
        child = subprocess.run([sys.executable, '-B', '-I', '-S', '-c', script,
                                str(Path(__file__).resolve().parents[1]), str(self.root), TRIAL, KEY],
                               env={}, cwd='/', timeout=10, check=False)
        self.assertEqual(child.returncode, 41)
        for attempt in (TRIAL, NEXT):
            with self.assertRaises(ValueError):
                with Lease(self.root, attempt):
                    self.fail('prior trial outstanding')
        with self.assertRaises(ValueError):
            recover(self.root, NEXT)
        self.assertFalse(retired(self.root, TRIAL))
        report = recover(self.root, TRIAL)
        self.assertFalse(report['complete'])
        self.assertEqual(report['admitted'], [KEY])
        self.assertIn('pending_completion', report['reasons'])
        self.assertTrue(retired(self.root, TRIAL))
        with self.assertRaises(ValueError):
            recover(self.root, TRIAL)
        with Lease(self.root, NEXT) as fresh:
            fresh.revoke()
            fresh.retire()

    def test_unknown_files_and_identity_changes_are_never_cleaned(self):
        with Lease(self.root, TRIAL) as lease:
            path = lease.workspace / 'unrelated'
            path.write_bytes(b'protected')
            lease.revoke()
            with self.assertRaises(ValueError):
                lease.retire()
        with self.assertRaises(ValueError):
            recover(self.root, TRIAL)
        self.assertEqual(path.read_bytes(), b'protected')
        renamed = lease.workspace.with_name('original')
        lease.workspace.rename(renamed)
        lease.workspace.mkdir()
        with self.assertRaises(ValueError):
            recover(self.root, TRIAL)
        self.assertTrue(lease.workspace.exists())
        self.assertEqual((renamed / 'unrelated').read_bytes(), b'protected')

    def test_mismatched_owned_path_and_orphan_entries_block_progress(self):
        other = self.root / 'other'
        other.write_bytes(b'outside')
        with self.assertRaises(ValueError):
            with Lease(self.root, TRIAL):
                self.fail('unrecognized inventory')
        self.assertEqual(list(self.root.iterdir()), [other])
        self.assertEqual(other.read_bytes(), b'outside')

    def test_no_follow_of_a_plausibly_named_symlink(self):
        with tempfile.TemporaryDirectory() as place, Lease(self.root, TRIAL) as lease:
            target = Path(place) / 'data'
            target.write_bytes(b'protected')
            (lease.workspace / 'candidate').symlink_to(target)
            lease.revoke()
            with self.assertRaises(ValueError):
                lease.retire()
            self.assertEqual(target.read_bytes(), b'protected')

    def test_missing_journal_cannot_be_silently_recreated(self):
        with Lease(self.root, TRIAL) as lease:
            lease.revoke()
            lease.retire()
        self.assertTrue(retired(self.root, TRIAL))
        lease.path.rename(self.root / 'moved')
        self.assertFalse(retired(self.root, TRIAL))
        self.assertFalse(lease.path.exists())

    def test_workspace_drift_does_not_leave_access_open(self):
        with Lease(self.root, TRIAL) as lease:
            lease.workspace.rename(lease.folder / 'moved')
            try:
                lease.revoke()
            except ValueError:
                pass  # Existing workspace evidence can no longer authorize retirement.
            with self.assertRaises(ValueError):
                lease.meter.admit(KEY, 'nested')
            with self.assertRaises(ValueError):
                lease.retire()

    def test_recovery_revokes_even_when_work_files_cannot_be_retired(self):
        with Lease(self.root, TRIAL) as lease:
            (lease.folder / 'unrecognized').write_bytes(b'protected')
        with self.assertRaises(ValueError):
            recover(self.root, TRIAL)
        with self.assertRaises(ValueError):
            lease.meter.admit(KEY, 'model')
        self.assertEqual((lease.folder / 'unrecognized').read_bytes(), b'protected')

    def test_invalid_final_state_never_authorizes_another_start(self):
        with Lease(self.root, TRIAL) as lease:
            lease.revoke()
            lease.retire()
        # The inode is unchanged. A marker cannot prove the journal is still valid.
        lease.path.write_bytes(b'truncated')
        self.assertFalse(retired(self.root, TRIAL))
        with self.assertRaises(ValueError):
            with Lease(self.root, NEXT):
                self.fail('corrupt evidence')
