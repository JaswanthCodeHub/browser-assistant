import unittest
from fastapi import FastAPI
from fastapi.testclient import TestClient
import local_security
import main as server_main


class PrivacyRedactionTests(unittest.TestCase):
    def test_redact_covers_provider_tokens_pem_and_jwts(self):
        sample = (
            f"groq={'gsk_' + '1234567890abcdefghij'} "
            f"openai={'sk-proj-' + '1234567890abcdefgh'} "
            f"google={'AIzaSyA' + '123456789012345678901234'} "
            f"gh={'ghp_' + '123456789012345678901234567890'} "
            f"aws={'AKIA' + 'IOSFODNN7EXAMPLE'} "
            f"slack={'xoxb-' + '1234567890-abcdef'} "
            f"jwt={'eyJhbGciOiJIUzI1NiJ9.' + 'eyJzdWIiOiIxMjM0NTY3ODkwIn0.' + 'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'} "
            f"{'-----BEGIN ' + 'RSA PRIVATE KEY-----'}\nMIIEowIBAAKCAQEA\n{'-----END ' + 'RSA PRIVATE KEY-----'}"
        )
        redacted = local_security.redact(sample)
        for leak in (
            "gsk_1234567890",
            "sk-proj-1234567890",
            "AIzaSyA1234567890",
            "ghp_1234567890",
            "AKIAIOSFODNN7EXAMPLE",
            "xoxb-1234567890",
            "eyJhbGciOiJIUzI1NiJ9",
            "MIIEowIBAAKCAQEA",
        ):
            self.assertNotIn(leak, redacted)
        self.assertIn("[redacted]", redacted)

    def test_redact_pii_masks_passwords_emails_and_phones_safely(self):
        raw = (
            'password="topSecretValue" email=alice@example.org '
            "tel=+1 (415) 555-0199 local=415-555-0142 "
            "date=2026-12-31 prose=best password hashing algorithm"
        )
        cleaned = local_security.redact_pii(raw)
        self.assertNotIn("topSecretValue", cleaned)
        self.assertNotIn("alice@example.org", cleaned)
        self.assertNotIn("555-0199", cleaned)
        self.assertNotIn("555-0142", cleaned)
        self.assertIn("[REDACTED_PASSWORD]", cleaned)
        self.assertIn("[REDACTED_EMAIL]", cleaned)
        self.assertIn("[REDACTED_PHONE]", cleaned)
        self.assertIn("2026-12-31", cleaned)
        self.assertIn("best password hashing algorithm", cleaned)

    def test_assistant_mode_header_and_health_modes(self):
        client = TestClient(server_main.app)
        health = client.get("/health")
        self.assertEqual(health.status_code, 200)
        payload = health.json()
        self.assertEqual(payload.get("assistant_modes_supported"), ["normal", "privacy", "collaborative", "recording"])
        self.assertIs(payload.get("privacy_pause_enforced_server_side"), False)
        self.assertIs(payload.get("collaborative_mode_supported"), True)
        self.assertIs(payload.get("recording_privacy_mode_supported"), True)

        # Explicitly marked Privacy Mode and Recording Privacy Mode AI requests are rejected with HTTP 423.
        blocked = client.post("/ask", json={"question": "test"}, headers={"X-Assistant-Mode": "privacy"})
        self.assertEqual(blocked.status_code, 423)
        self.assertEqual(blocked.json().get("detail", {}).get("code"), "privacy_mode_active")

        blocked_rec = client.post("/ask", json={"question": "test"}, headers={"X-Assistant-Mode": "recording"})
        self.assertEqual(blocked_rec.status_code, 423)
        self.assertEqual(blocked_rec.json().get("detail", {}).get("code"), "recording_privacy_mode_active")

        # Collaborative Mode requests are never blocked with HTTP 423 by Privacy middleware.
        app = FastAPI()
        local_security.install_local_guards(app)

        @app.post("/ask")
        async def _fake_ask():
            return {"ok": True, "mode": "collaborative"}

        mw_client = TestClient(app)
        self.assertEqual(
            mw_client.post("/ask", headers={"X-Assistant-Mode": "privacy"}).status_code,
            423,
        )
        self.assertEqual(
            mw_client.post("/ask", headers={"X-Assistant-Mode": "recording"}).status_code,
            423,
        )
        ok_collab = mw_client.post("/ask", headers={"X-Assistant-Mode": "collaborative"})
        self.assertEqual(ok_collab.status_code, 200)
        self.assertEqual(ok_collab.json(), {"ok": True, "mode": "collaborative"})
        ok_normal = mw_client.post("/ask")
        self.assertEqual(ok_normal.status_code, 200)


if __name__ == "__main__":
    unittest.main()
