import unittest
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
from local_security import install_local_guards


class HostedSecurityTests(unittest.TestCase):
    def client(self, *, token='fixture-password', extra='', render='browser-assistant.onrender.com'):
        with patch.dict('os.environ', {'SERVER_API_TOKEN': token, 'SERVER_ALLOWED_HOSTS': extra,
                                     'RENDER_EXTERNAL_HOSTNAME': render}):
            app = FastAPI()
            install_local_guards(app)
        @app.api_route('/probe', methods=['GET', 'POST'])
        def probe():
            return {'ok': True}
        return TestClient(app, base_url='https://browser-assistant.onrender.com')

    def test_exact_render_host_requires_password_and_accepts_extension_request(self):
        with self.client() as client:
            self.assertEqual(client.get('/probe').status_code, 401)
            self.assertEqual(client.get('/probe', headers={'Authorization': 'Bearer wrong'}).status_code, 401)
            response = client.post('/probe', headers={'Authorization': 'Bearer fixture-password',
                'Origin': 'chrome-extension://' + 'a' * 32}, json={'text': 'fixture'})
            self.assertEqual(response.status_code, 200)
            self.assertTrue(response.json()['ok'])

    def test_other_tenants_and_forwarded_headers_cannot_bypass_host_check(self):
        with self.client() as client:
            for host in ('another.onrender.com', 'evil.example', 'browser-assistant.onrender.com.evil.example'):
                with self.subTest(host=host):
                    self.assertEqual(client.get('/probe', headers={'Host': host,
                        'X-Forwarded-Host': 'browser-assistant.onrender.com',
                        'Authorization': 'Bearer fixture-password'}).status_code, 400)

    def test_hosted_domain_is_not_enabled_without_a_token(self):
        with self.client(token='') as client:
            self.assertEqual(client.get('/probe').status_code, 400)
            self.assertEqual(client.get('/probe', headers={'Host': 'localhost'}).status_code, 200)

    def test_custom_host_is_not_enabled_without_a_token(self):
        with self.client(token='', extra='api.example.test') as client:
            self.assertEqual(client.get('/probe', headers={'Host': 'api.example.test'}).status_code, 400)
            self.assertEqual(client.get('/probe', headers={'Host': 'localhost'}).status_code, 200)

    def test_cross_site_origin_stays_blocked_even_with_correct_password(self):
        with self.client() as client:
            self.assertEqual(client.get('/probe', headers={'Authorization': 'Bearer fixture-password',
                'Origin': 'https://evil.example'}).status_code, 403)

    def test_explicit_custom_host_and_loopback_port(self):
        with self.client(extra='api.example.test') as client:
            for host in ('api.example.test', '127.0.0.1:8000', '[::1]:8000'):
                with self.subTest(host=host):
                    self.assertEqual(client.get('/probe', headers={'Host': host,
                        'Authorization': 'Bearer fixture-password'}).status_code, 200)

    def test_invalid_host_authorities_are_rejected(self):
        with self.client() as client:
            for host in ('user@browser-assistant.onrender.com', 'browser-assistant.onrender.com/path',
                         'browser-assistant.onrender.com:invalid', 'browser-assistant.onrender.com#fragment'):
                with self.subTest(host=host):
                    self.assertEqual(client.get('/probe', headers={'Host': host,
                        'Authorization': 'Bearer fixture-password'}).status_code, 400)
