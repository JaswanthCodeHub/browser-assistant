import json
from pathlib import Path
import socket
from tempfile import TemporaryDirectory
import unittest

import watchdog_server


class WatchdogServerTests(unittest.TestCase):
    def test_acquire_watchdog_lock_enforces_single_instance(self):
        with socket.socket() as free_probe:
            free_probe.bind(("127.0.0.1", 0))
            port = free_probe.getsockname()[1]

        first = watchdog_server.acquire_watchdog_lock(port)
        self.assertIsNotNone(first)
        try:
            second = watchdog_server.acquire_watchdog_lock(port)
            self.assertIsNone(second)
        finally:
            first.close()

        third = watchdog_server.acquire_watchdog_lock(port)
        self.assertIsNotNone(third)
        third.close()

    def test_read_workspace_version_requires_matching_ready_and_manifest(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            ext = root / "extension"
            ext.mkdir()
            (ext / "manifest.json").write_text(json.dumps({"version": "2.9.44"}), encoding="utf-8")
            (ext / "workspace-release.json").write_text(json.dumps({"version": "2.9.43"}), encoding="utf-8")
            self.assertIsNone(watchdog_server.read_workspace_version(root))

            (ext / "workspace-release.json").write_text(json.dumps({"version": "2.9.44"}), encoding="utf-8")
            self.assertEqual(watchdog_server.read_workspace_version(root), "2.9.44")
