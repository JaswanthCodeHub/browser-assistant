"""Deterministic subprocess fixtures; never invokes a model or reads auth files."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
from coordinator import (
    ProcessResult, classify, classify_codex, run_bounded, expected_result,
    startup_blockers, codex_startup_blockers, opencode_startup_blockers,
    child_environment, execute_fixture, execute_continuity, save_checkpoint,
    installed_worker_candidates, locate_codex_command, check_codex_auth_readiness,
    worker_readiness, _execution_guard,
)


class CoordinatorTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.cwd = Path(self.temp.name)

    def worker(self, source, **kwargs):
        return run_bounded([sys.executable, '-c', source], self.cwd, **kwargs)

    def test_structured_documentation_and_software_results_independently_verified(self):
        for fixture in ['documentation', 'software']:
            envelope = {'status': 'SUCCESS', 'response': json.dumps(expected_result(fixture))}
            result = self.worker('print(' + repr(json.dumps(envelope)) + ')')
            self.assertEqual(classify(result, fixture)['status'], 'verified')

    def test_permission_quota_and_login_denials_never_count_as_success(self):
        for message, expected in [('soft-denied: write_file requires approval', 'permission_denied'),
                                  ('quota exhausted', 'quota_exhausted'),
                                  ('authentication required', 'authentication_required'),
                                  ('getaddrinfo ENOTFOUND', 'network_unavailable')]:
            result = self.worker('import sys;print('+repr(message)+',file=sys.stderr);print('+repr(json.dumps({'status':'SUCCESS','response':expected_result('software')}))+')')
            self.assertEqual(classify(result, 'software')['status'], expected)

    def test_wrong_partial_malformed_and_nonzero_results_rejected(self):
        cases = [('not json', 0, 'invalid_output'),
                 (json.dumps({'status':'RUNNING'}), 0, 'worker_incomplete'),
                 (json.dumps({'status':'SUCCESS','response':{'function':'add','result':6}}), 0, 'validation_failed'),
                 (json.dumps({'status':'SUCCESS','response':expected_result('software')}), 1, 'worker_failed')]
        for out, code, expected in cases:
            self.assertEqual(classify(ProcessResult('exited', code, out), 'software')['status'], expected)

    def test_timeout_and_cancellation_stop_process(self):
        result = self.worker('import time;time.sleep(60)', timeout=0.2)
        self.assertEqual(result.status, 'timeout'); self.assertTrue(result.cleanup_verified)
        cancel = threading.Event(); timer = threading.Timer(0.3, cancel.set); timer.start()
        try: result = self.worker('import time;time.sleep(60)', timeout=5, cancel=cancel)
        finally: timer.cancel()
        self.assertEqual(result.status, 'cancelled'); self.assertTrue(result.cleanup_verified)
        cancel.set()
        self.assertEqual(self.worker('raise RuntimeError("must not launch")', cancel=cancel).status, 'cancelled')

    def test_output_budget_and_launch_failure_are_bounded(self):
        result = self.worker('import sys;sys.stdout.write("x"*200000);sys.stdout.flush()', output_limit=1024)
        self.assertEqual(result.status, 'output_limit'); self.assertLessEqual(len(result.stdout), 1024)
        self.assertEqual(run_bounded([str(self.cwd/'missing.exe')], self.cwd).status, 'launch_failed')

    def test_global_mcp_hooks_and_plugins_fail_closed_before_worker_start(self):
        folder = self.cwd/'.gemini/config'; folder.mkdir(parents=True)
        (folder/'mcp_config.json').write_text(json.dumps({'mcpServers':{'memory':{'command':'must-not-start'}}}))
        (folder/'hooks.json').write_text('{}'); (folder/'plugins').mkdir(); (folder/'plugins/plugin').mkdir()
        self.assertEqual(startup_blockers(self.cwd), ['enabled_global_mcp','global_hooks_require_review','global_plugins_require_review'])
        with patch('coordinator.locate_worker', return_value=Path(sys.executable)), patch('coordinator.Path.home', return_value=self.cwd), patch('coordinator.run_bounded') as launch:
            self.assertEqual(execute_fixture('documentation', lock_file=self.cwd / 'worker.lock')['status'], 'isolation_blocked')
            launch.assert_not_called()
        settings = self.cwd / '.gemini/antigravity-cli/settings.json'
        settings.parent.mkdir(parents=True)
        settings.write_text(json.dumps({'modelProvider': 'gemini'}))
        self.assertIn('custom_provider_requires_review', startup_blockers(self.cwd))
        (folder / 'mcp_config.json').write_text('[]')
        self.assertIn('unreadable_global_configuration', startup_blockers(self.cwd))

    def test_provider_secrets_not_inherited_and_arbitrary_goals_not_supported(self):
        with patch.dict(os.environ, {'GEMINI_API_KEY':'synthetic-never-forward','GROQ_API_KEY':'synthetic-never-forward',
                                      'ANTHROPIC_API_KEY':'synthetic-never-forward','OPENAI_API_KEY':'synthetic-never-forward'}):
            self.assertFalse(any('API_KEY' in k for k in child_environment()))
        with self.assertRaises(ValueError): execute_fixture('arbitrary user prompt')

    def test_startup_config_requires_literal_disabled_boolean_and_read_access(self):
        folder = self.cwd / '.gemini/config'
        folder.mkdir(parents=True)
        config = folder / 'mcp_config.json'
        for disabled in ('false', 'true', 1, None, False):
            config.write_text(json.dumps({'mcpServers': {'memory': {'disabled': disabled}}}))
            self.assertIn('enabled_global_mcp', startup_blockers(self.cwd))
        config.write_text(json.dumps({'mcpServers': {'memory': {'disabled': True}}}))
        self.assertNotIn('enabled_global_mcp', startup_blockers(self.cwd))
        with patch('coordinator.Path.read_text', side_effect=PermissionError('synthetic denied')):
            self.assertIn('unreadable_global_configuration', startup_blockers(self.cwd))

    def test_checkpoint_retains_validated_evidence_only(self):
        result = {'status':'verified','result':expected_result('software'),'secret':'never-save','stderr':'private'}
        first = save_checkpoint(result, 'software', self.cwd)
        second = save_checkpoint(result, 'software', self.cwd)
        self.assertNotEqual(first, second)
        data = json.loads(first.read_text())
        self.assertEqual(data['result'], expected_result('software'))
        self.assertNotIn('secret', data); self.assertNotIn('stderr', data)
        with self.assertRaises(ValueError): save_checkpoint({'status':'verified','result':{}}, 'software', self.cwd)

    def test_discovery_checks_existing_installed_paths_without_launch(self):
        codex = self.cwd/'.codex/.sandbox-bin/codex.exe'; codex.parent.mkdir(parents=True); codex.touch()
        opencode = self.cwd/'AppData/Local/Programs/ai.opencode.desktop/resources/opencode-cli.exe'
        opencode.parent.mkdir(parents=True); opencode.touch()
        with patch('coordinator.shutil.which', return_value=None):
            self.assertEqual(installed_worker_candidates(self.cwd), {'codex':True,'claude':False,'opencode':True,'agy':False})

    @unittest.skipUnless(os.name == 'nt', 'Windows Job Object descendant containment')
    def test_containment_failure_never_launches_external_worker(self):
        marker = self.cwd/'must-not-exist'
        with patch('coordinator.WindowsJob', side_effect=OSError('synthetic containment failure')):
            result = run_bounded([sys.executable,'-c','import pathlib,sys;pathlib.Path(sys.argv[1]).touch()',str(marker)],self.cwd,timeout=5)
        self.assertEqual(result.status,'containment_unavailable')
        self.assertFalse(marker.exists())

    @unittest.skipUnless(os.name == 'nt', 'Windows Job Object descendant containment')
    def test_exited_parent_cannot_leave_background_descendant(self):
        marker = self.cwd/'child.pid'
        source = 'import subprocess,sys,pathlib; p=subprocess.Popen([sys.executable,"-c","import time;time.sleep(60)"]);pathlib.Path(sys.argv[1]).write_text(str(p.pid))'
        result = run_bounded([sys.executable,'-c',source,str(marker)],self.cwd,timeout=5)
        self.assertEqual(result.status,'exited');self.assertTrue(result.cleanup_verified)
        import ctypes
        kernel=ctypes.WinDLL('kernel32',use_last_error=True)
        kernel.OpenProcess.restype=ctypes.c_void_p
        handle=kernel.OpenProcess(0x1000,False,int(marker.read_text()))
        if handle:
            try:
                code=ctypes.c_ulong();kernel.GetExitCodeProcess(ctypes.c_void_p(handle),ctypes.byref(code))
                self.assertNotEqual(code.value,259,'Descendant still active')
            finally:kernel.CloseHandle(ctypes.c_void_p(handle))

    def test_codex_discovery_isolation_blockers_and_jsonl_classification(self):
        exe_name = 'codex.exe' if os.name == 'nt' else 'codex'
        codex_bin = self.cwd / 'AppData/Roaming/npm/node_modules/@openai/codex/vendor/bin' / exe_name
        codex_bin.parent.mkdir(parents=True)
        codex_bin.touch()
        self.assertEqual(locate_codex_command(self.cwd), [str(codex_bin.resolve())])
        self.assertTrue(installed_worker_candidates(self.cwd)['codex'])

        ws = self.cwd / 'ws'; ws.mkdir()
        self.assertEqual(codex_startup_blockers(self.cwd, ws), [])
        (ws / 'AGENTS.md').write_text('override')
        (self.cwd / '.codex/hooks.json').parent.mkdir(parents=True)
        (self.cwd / '.codex/hooks.json').write_text('{}')
        self.assertEqual(codex_startup_blockers(self.cwd, ws), ['global_hooks_require_review', 'workspace_override_present'])

        opencode_cfg = self.cwd / '.config/opencode/opencode.jsonc'
        opencode_cfg.parent.mkdir(parents=True)
        opencode_cfg.write_text('{\n  // comment\n  "mcp": {"omnimind": {"enabled": true}}\n}')
        self.assertEqual(opencode_startup_blockers(self.cwd), ['enabled_global_mcp'])

        last_msg = self.cwd / 'last.json'
        last_msg.write_text(json.dumps(expected_result('software')))
        ok_jsonl = '\n'.join([
            json.dumps({'type': 'thread.started'}),
            json.dumps({'type': 'turn.started'}),
            json.dumps({'type': 'item.completed', 'item': {'type': 'agent_message', 'text': json.dumps(expected_result('software'))}}),
            json.dumps({'type': 'turn.completed'}),
        ])
        self.assertEqual(classify_codex(ProcessResult('exited', 0, ok_jsonl), 'software', last_msg)['status'], 'verified')

        # Any attempted MCP call or command execution inside JSONL fails closed.
        mcp_jsonl = ok_jsonl + '\n' + json.dumps({'type': 'item.completed', 'item': {'type': 'mcp_tool_call', 'name': 'omnimind'}})
        self.assertEqual(classify_codex(ProcessResult('exited', 0, mcp_jsonl), 'software', last_msg)['status'], 'isolation_violation')
        self.assertEqual(classify_codex(ProcessResult('exited', 1, '', 'quota exceeded'), 'software', last_msg)['status'], 'quota_exhausted')

    def test_codex_auth_readiness_and_bounded_continuity_respects_refusals(self):
        with patch('coordinator.locate_codex_command', return_value=[sys.executable]), \
             patch('coordinator.run_bounded', return_value=ProcessResult('exited', 0, 'Logged in using ChatGPT\n')):
            auth = check_codex_auth_readiness(self.cwd)
            self.assertEqual(auth, {'installed': True, 'auth_status': 'chatgpt_subscription_ready', 'api_key_free_ready': True})

        calls = []
        def fake_exec(fixture, *, worker='antigravity_cli', timeout=30, cancel=None):
            calls.append(worker)
            if worker == 'antigravity_cli':
                return {'worker': worker, 'fixture': fixture, 'status': 'isolation_blocked', 'worker_started': False}
            return {'worker': worker, 'fixture': fixture, 'status': 'verified', 'result': expected_result(fixture)}

        with patch('coordinator._execute_single_attempt', side_effect=fake_exec), \
             patch('coordinator._execution_guard') as guard:
            guard.return_value.__enter__.return_value = True
            handoff = execute_continuity('documentation', ('antigravity_cli', 'codex_cli'), allow_alternative=True)
            self.assertEqual(handoff['status'], 'verified')
            self.assertTrue(handoff['continuity_used'])
            self.assertEqual(calls, ['antigravity_cli', 'codex_cli'])

        # Refusals / permission denials must never silently retry another worker.
        calls.clear()
        with patch('coordinator._execute_single_attempt', return_value={'worker': 'antigravity_cli', 'status': 'permission_denied', 'worker_started': True}), \
             patch('coordinator._execution_guard') as guard:
            guard.return_value.__enter__.return_value = True
            denied = execute_continuity('documentation', ('antigravity_cli', 'codex_cli'), allow_alternative=True)
            self.assertEqual(denied['status'], 'permission_denied')
            self.assertFalse(denied['continuity_used'])

        with patch('coordinator.locate_codex_command', return_value=None):
            summary = worker_readiness(self.cwd)
            self.assertIn('antigravity_cli', summary)
            self.assertIn('codex_cli', summary)
            self.assertFalse(summary['codex_cli']['installed'])

    def test_duplicate_execution_lock_and_bounded_transient_retry(self):
        lock_file = self.cwd / 'worker.lock'
        with _execution_guard(lock_file) as acquired:
            self.assertTrue(acquired)
            blocked = execute_fixture('documentation', worker='codex', lock_file=lock_file)
            self.assertEqual(blocked['status'], 'duplicate_execution_blocked')
            self.assertFalse(blocked['worker_started'])
        # Lock released cleanly after exiting guard.
        with _execution_guard(lock_file) as reacquired:
            self.assertTrue(reacquired)

        # Transient network drop recovers on 2nd try when explicitly enabled.
        attempts = [
            {'worker': 'codex_cli', 'fixture': 'software', 'status': 'network_unavailable'},
            {'worker': 'codex_cli', 'fixture': 'software', 'status': 'verified', 'result': expected_result('software')},
        ]
        with patch('coordinator._execute_single_attempt', side_effect=attempts) as mock_attempt:
            res = execute_fixture('software', worker='codex', retry_transient=True, lock_file=lock_file)
            self.assertEqual(res['status'], 'verified')
            self.assertEqual(res['transient_retries'], 1)
            self.assertEqual(mock_attempt.call_count, 2)

        # Quota exhausted and permission denials NEVER retry even with retry_transient=True.
        for non_retryable in ('quota_exhausted', 'permission_denied'):
            with patch('coordinator._execute_single_attempt', return_value={'worker': 'codex_cli', 'fixture': 'software', 'status': non_retryable}) as mock_attempt:
                res = execute_fixture('software', worker='codex', retry_transient=True, lock_file=lock_file)
                self.assertEqual(res['status'], non_retryable)
                self.assertEqual(res['transient_retries'], 0)
                self.assertEqual(mock_attempt.call_count, 1)


if __name__ == '__main__': unittest.main()
