import unittest
import local_security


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


if __name__ == "__main__":
    unittest.main()
