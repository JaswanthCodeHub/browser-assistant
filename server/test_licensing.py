import hashlib
import hmac
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

import licensing
import main as server_main


class LicensingTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.db_path = Path(self._tmp.name) / "billing.db"
        self.store = licensing.BillingStore(self.db_path)

    def tearDown(self):
        self._tmp.cleanup()

    def test_hashed_license_storage_and_lifecycle(self):
        raw_key, prefix, meta = self.store.issue_license(email="buyer@example.com", days=30, daily_limit=5)[0], "", None
        # Retrieve cleanly using tuple return
        self.store = licensing.BillingStore(Path(self._tmp.name) / "billing2.db")
        raw_key, meta = self.store.issue_license(email="buyer@example.com", days=30, daily_limit=5)
        self.assertTrue(raw_key.startswith("BA-PRO-"))
        self.assertEqual(meta["plan"], "pro")
        # Raw key must never exist in SQLite file.
        conn = sqlite3.connect(self.store.db_path)
        rows = conn.execute("SELECT license_hash, key_prefix FROM licenses").fetchall()
        conn.close()
        self.assertEqual(len(rows), 1)
        self.assertNotIn(raw_key, rows[0][0])
        self.assertEqual(rows[0][0], licensing.hash_license_key(raw_key))
        self.assertEqual(rows[0][1], meta["key_prefix"])

        ok, lic, status = self.store.validate_license(raw_key)
        self.assertTrue(ok)
        self.assertEqual(status, "active")
        self.assertIsNotNone(lic)

        # Invalid key rejected.
        self.assertEqual(self.store.validate_license("BA-PRO-0000-0000-0000")[0], False)
        self.assertEqual(self.store.validate_license("BA-PRO-0000-0000-0000")[2], "invalid")

        # Expired key rejected.
        ok_exp, _, status_exp = self.store.validate_license(raw_key, now_ts=meta["expires_at"] + 5)
        self.assertFalse(ok_exp)
        self.assertEqual(status_exp, "expired")

        # Revoked key rejected.
        self.assertEqual(self.store.revoke_license(key_prefix=meta["key_prefix"]), 1)
        ok_rev, _, status_rev = self.store.validate_license(raw_key)
        self.assertFalse(ok_rev)
        self.assertEqual(status_rev, "revoked")

    def test_freemium_quotas_pro_features_and_release(self):
        app = FastAPI()
        app.include_router(licensing.create_billing_router(self.store))

        @app.post("/test/{feature}")
        async def _feat(feature: str, request_obj=None):
            from fastapi import Request
            return {"ok": True}

        # Drive check_and_consume_feature directly with Starlette Request stubs.
        from starlette.requests import Request as StarletteRequest

        def make_req(headers: dict[str, str]):
            raw_headers = [(k.lower().encode(), v.encode()) for k, v in headers.items()]
            return StarletteRequest({
                "type": "http",
                "method": "POST",
                "path": "/solve",
                "headers": raw_headers,
                "client": ("127.0.0.1", 12345),
                "server": ("127.0.0.1", 8000),
                "scheme": "http",
                "query_string": b"",
            })

        with patch.dict(os.environ, {"LICENSING_ENABLED": "false"}):
            allowed, res, err = licensing.check_and_consume_feature(make_req({}), "vision_scan", self.store)
            self.assertTrue(allowed)
            self.assertIsNone(res)
            self.assertIsNone(err)

        with patch.dict(os.environ, {"LICENSING_ENABLED": "true", "FREE_DAILY_TEXT_LIMIT": "2", "PRO_DAILY_LIMIT": "3"}):
            free_req = make_req({"X-Client-Id": "free-user-install-1234"})
            # Free user blocked from Pro-only features (402).
            for pro_feat in ("vision_scan", "coding", "journal", "agentic"):
                allowed, _, err = licensing.check_and_consume_feature(free_req, pro_feat, self.store)
                self.assertFalse(allowed)
                self.assertEqual(err.status_code, 402)
                self.assertEqual(json.loads(err.body)["detail"]["code"], "upgrade_required")

            # Free user gets exactly 2 text scans, then 429.
            a1, r1, _ = licensing.check_and_consume_feature(free_req, "text_scan", self.store)
            a2, r2, _ = licensing.check_and_consume_feature(free_req, "text_scan", self.store)
            a3, _, e3 = licensing.check_and_consume_feature(free_req, "text_scan", self.store)
            self.assertTrue(a1 and a2)
            self.assertFalse(a3)
            self.assertEqual(e3.status_code, 429)
            self.assertEqual(json.loads(e3.body)["detail"]["code"], "quota_exceeded")

            # Releasing one slot allows retrying after an unexpected 5xx error.
            self.store.release_usage(*r2)
            a4, _, _ = licensing.check_and_consume_feature(free_req, "text_scan", self.store)
            self.assertTrue(a4)

            # Pro license unlocks every feature and respects PRO_DAILY_LIMIT safety cap.
            raw_key, _ = self.store.issue_license(email="pro@example.com", days=30, daily_limit=3)
            pro_req = make_req({"X-License-Key": raw_key})
            for feat in ("vision_scan", "coding", "journal"):
                ok, _, _ = licensing.check_and_consume_feature(pro_req, feat, self.store)
                self.assertTrue(ok)
            ok_over, _, e_over = licensing.check_and_consume_feature(pro_req, "text_scan", self.store)
            self.assertFalse(ok_over)
            self.assertEqual(e_over.status_code, 429)

    def test_razorpay_verify_replay_webhook_and_admin_auth(self):
        app = FastAPI()
        app.include_router(licensing.create_billing_router(self.store))
        client = TestClient(app)
        secret = "rzp_test_secret_value"
        wh_secret = "wh_test_secret_value"
        admin_tok = "admin_bearer_secret_99"

        env = {
            "LICENSING_ENABLED": "true",
            "RAZORPAY_KEY_ID": "rzp_test_keyid",
            "RAZORPAY_KEY_SECRET": secret,
            "RAZORPAY_WEBHOOK_SECRET": wh_secret,
            "BILLING_ADMIN_TOKEN": "",
        }
        with patch.dict(os.environ, env):
            # Admin routes fail closed (503) without BILLING_ADMIN_TOKEN.
            self.assertEqual(client.post("/billing/admin/issue", json={"email": "a@b.com"}).status_code, 503)

            # Create order record and test HMAC verification.
            plan = licensing.configured_plans()["pro_monthly"]
            self.store.create_order_record("order_test_1", "buyer@example.com", plan)

            bad = client.post("/billing/verify", json={
                "razorpay_order_id": "order_test_1",
                "razorpay_payment_id": "pay_test_1",
                "razorpay_signature": "deadbeef" * 8,
            })
            self.assertEqual(bad.status_code, 400)

            sig = hmac.new(secret.encode(), b"order_test_1|pay_test_1", hashlib.sha256).hexdigest()
            good = client.post("/billing/verify", json={
                "razorpay_order_id": "order_test_1",
                "razorpay_payment_id": "pay_test_1",
                "razorpay_signature": sig,
                "email": "buyer@example.com",
            })
            self.assertEqual(good.status_code, 200)
            issued_key = good.json()["license_key"]
            self.assertTrue(issued_key.startswith("BA-PRO-"))

            # Replay does not mint a second license key.
            replay = client.post("/billing/verify", json={
                "razorpay_order_id": "order_test_1",
                "razorpay_payment_id": "pay_test_1",
                "razorpay_signature": sig,
            })
            self.assertEqual(replay.status_code, 200)
            self.assertTrue(replay.json()["already_issued"])
            self.assertNotIn("license_key", replay.json())

            # Activate returns valid Pro snapshot.
            act = client.post("/billing/activate", json={"license_key": issued_key})
            self.assertEqual(act.status_code, 200)
            self.assertEqual(act.json()["plan"], "pro")

            # Refund webhook with invalid signature rejected; valid signature revokes license.
            refund_body = json.dumps({
                "event": "payment.refunded",
                "payload": {"payment": {"entity": {"id": "pay_test_1", "order_id": "order_test_1"}}},
            }).encode("utf-8")
            self.assertEqual(
                client.post("/billing/webhook", content=refund_body, headers={"X-Razorpay-Signature": "bad"}).status_code,
                400,
            )
            wh_sig = hmac.new(wh_secret.encode(), refund_body, hashlib.sha256).hexdigest()
            wh_ok = client.post("/billing/webhook", content=refund_body, headers={"X-Razorpay-Signature": wh_sig})
            self.assertEqual(wh_ok.status_code, 200)
            self.assertEqual(wh_ok.json()["revoked"], 1)
            self.assertEqual(client.post("/billing/activate", json={"license_key": issued_key}).status_code, 403)

        # Admin issue & revoke work strictly with valid BILLING_ADMIN_TOKEN.
        with patch.dict(os.environ, {**env, "BILLING_ADMIN_TOKEN": admin_tok}):
            self.assertEqual(client.post("/billing/admin/issue", json={"days": 7}).status_code, 401)
            issued = client.post(
                "/billing/admin/issue",
                json={"email": "vip@example.com", "days": 7, "daily_limit": 25},
                headers={"Authorization": f"Bearer {admin_tok}"},
            )
            self.assertEqual(issued.status_code, 200)
            k = issued.json()["license_key"]
            rev = client.post(
                "/billing/admin/revoke",
                json={"license_key": k},
                headers={"Authorization": f"Bearer {admin_tok}"},
            )
            self.assertEqual(rev.status_code, 200)
            self.assertEqual(rev.json()["revoked"], 1)

    def test_main_app_health_checkout_and_vision_gate(self):
        client = TestClient(server_main.app)
        with patch.dict(os.environ, {"LICENSING_ENABLED": "true", "FREE_DAILY_TEXT_LIMIT": "7"}):
            h = client.get("/health")
            self.assertEqual(h.status_code, 200)
            self.assertTrue(h.json()["licensing_enabled"])
            self.assertEqual(h.json()["free_daily_text_limit"], 7)

            checkout = client.get("/billing/checkout")
            self.assertEqual(checkout.status_code, 200)
            self.assertIn("checkout.razorpay.com/v1/checkout.js", checkout.text)

            blocked_vis = client.post("/solve-vision", json={"images": []}, headers={"X-Client-Id": "test-client-9999"})
            self.assertEqual(blocked_vis.status_code, 402)
            self.assertEqual(blocked_vis.json()["detail"]["code"], "upgrade_required")

            blocked_code = client.post(
                "/solve",
                json={"text": "Write a Python function to reverse a string", "practice_type": "code", "language": "python"},
                headers={"X-Client-Id": "test-client-9999"},
            )
            self.assertEqual(blocked_code.status_code, 402)
            self.assertEqual(blocked_code.json()["detail"]["feature"], "coding")


if __name__ == "__main__":
    unittest.main()
