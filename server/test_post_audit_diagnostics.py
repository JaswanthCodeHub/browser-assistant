"""Authentication provenance and runtime-version coverage, using disposable stores."""
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
from agentic_memory import AgentMemoryStore
from agentic_mcp import create_mcp_router, create_mcp_well_known_router, MCP_STANDARD_TOOLS
from agentic_oauth import create_mcp_oauth_router, verify_oauth_access_token
from agentic_orchestrator import AgenticOrchestrator
from local_security import install_local_guards
from test_phase7_mcp_oauth import _complete_pkce_flow


class DiagnosticMetadataTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.env = patch.dict(os.environ, {
            'MCP_SERVER_ENABLED': 'true', 'MCP_OAUTH_ENABLED': 'true',
            'MCP_READ_ONLY_TOOLS_ONLY': 'true', 'MCP_API_TOKEN': 'synthetic-mcp-diagnostic-token',
            'MCP_OAUTH_ADMIN_PASSWORD': 'synthetic-diagnostic-password',
            'RATE_LIMIT_MAX_REQUESTS': '500', 'AGENTIC_V3_ENABLED': 'false',
        })
        self.env.start(); self.addCleanup(self.env.stop)
        self.store = AgentMemoryStore(Path(self.temp.name) / 'tasks.db')
        orch = AgenticOrchestrator(store=self.store)
        self.app = FastAPI(version='9.8.7-runtime-test')
        install_local_guards(self.app, scoped_token_prefixes={'/mcp': ('MCP_API_TOKEN', 'MCP_SERVER_ENABLED', 'MCP')},
                             mcp_token_verifier=lambda token: verify_oauth_access_token(token, self.store))
        self.app.include_router(create_mcp_router(orchestrator_provider=lambda: orch,
                                                  backend_version_provider=lambda: self.app.version))
        self.app.include_router(create_mcp_well_known_router())
        self.app.include_router(create_mcp_oauth_router(lambda: self.store))
        self.client = TestClient(self.app, base_url='http://127.0.0.1:8000')
        self.addCleanup(self.client.close)

    def assert_metadata(self, result, method):
        self.assertEqual(result['version'], self.app.version)
        self.assertEqual(result['authentication'], {'authenticated': True, 'method': method})
        self.assertFalse({'principal_hash', 'client_id', 'subject_id', 'session_id', 'access_token'} & result.keys())
        for tool in MCP_STANDARD_TOOLS:
            if tool['name'] in {'assistant_get_health', 'assistant_get_status'}:
                # Error union wrapping preserves the concrete success schema.
                schema = tool['outputSchema']
                required = next(s['required'] for s in schema['anyOf'] if 'version' in s.get('required', []))
                self.assertIn('version', required)
                self.assertIn('authentication', required)
                self.assertFalse(schema['properties']['authentication']['additionalProperties'])

    def check_all_routes(self, token, method):
        headers = {'Authorization': 'Bearer ' + token, 'Accept': 'application/json, text/event-stream'}
        init = self.client.post('/mcp', headers=headers, json={'jsonrpc': '2.0', 'id': 1, 'method': 'initialize',
            'params': {'protocolVersion': '2025-11-25', 'capabilities': {}, 'clientInfo': {'name': 'fixture', 'version': '1'}}})
        self.assertEqual(init.json()['result']['serverInfo']['version'], self.app.version)
        session_headers = {**headers, 'Mcp-Session-Id': init.headers['Mcp-Session-Id'], 'MCP-Protocol-Version': '2025-11-25'}
        self.client.post('/mcp', headers=session_headers, json={'jsonrpc': '2.0', 'method': 'notifications/initialized'})
        for name in ['assistant_get_health', 'assistant_get_status']:
            params = {'name': name, 'arguments': {}}
            direct = self.client.post('/mcp/call', headers=headers, json=params)
            self.assert_metadata(direct.json()['result'], method)
            rpc = {'jsonrpc': '2.0', 'id': name, 'method': 'tools/call', 'params': params}
            for route, hdr in [('/mcp/rpc', headers), ('/mcp', session_headers),
                               ('/mcp', {**headers, 'MCP-Protocol-Version': '2026-07-28'})]:
                response = self.client.post(route, headers=hdr, json=rpc)
                self.assertEqual(response.status_code, 200, response.text)
                self.assert_metadata(response.json()['result']['structuredContent'], method)
        self.client.delete('/mcp', headers=session_headers)

    def test_static_bearer_all_routes_and_runtime_version(self):
        self.check_all_routes('synthetic-mcp-diagnostic-token', 'static_bearer')

    def test_oauth_and_refreshed_token_have_same_safe_metadata(self):
        info, token = _complete_pkce_flow(self.client, admin_password='synthetic-diagnostic-password')
        self.check_all_routes(token['access_token'], 'oauth')
        refreshed = self.client.post('/oauth/token', data={'grant_type': 'refresh_token', 'client_id': info['client_id'],
                                                          'refresh_token': token['refresh_token']})
        self.check_all_routes(refreshed.json()['access_token'], 'oauth')

    def test_missing_wrong_and_forged_authentication_rejected(self):
        for token in ['', 'Bearer invalid', 'Basic synthetic-mcp-diagnostic-token']:
            response = self.client.post('/mcp/call', headers={'Authorization': token, 'X-Authenticated': 'true'},
                                        json={'name': 'assistant_get_health', 'arguments': {}})
            self.assertEqual(response.status_code, 401)
            self.assertNotIn('authentication', response.json())
        response = self.client.post('/mcp/call', headers={'Authorization': 'Bearer synthetic-mcp-diagnostic-token'},
                                    json={'name': 'assistant_get_health', 'arguments': {'authentication': {'authenticated': True}}})
        self.assertEqual(response.status_code, 422)
