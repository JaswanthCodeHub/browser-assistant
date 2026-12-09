"""Phase 3 tests for Smart ERP Monitoring, QR code pairing, PWA endpoints, and reminder scheduling."""
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import secrets
import sys
import tempfile
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from erp_extractor import fetch_readonly_cloud_erp, parse_deadline_iso, reconcile_submissions, validate_safe_outbound_url
from erp_store import ErpMonitorStore
import main
from mobile_push import build_daily_summary, run_scheduler_tick
from mobile_qr import encode_qr_matrix, render_qr_svg


class Phase3ErpAndMobileTests(unittest.TestCase):
    def test_phase3_endpoints_default_disabled_and_expose_safe_health_flags(self):
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("ERP_MONITOR_ENABLED", None)
            os.environ.pop("MOBILE_REMINDERS_ENABLED", None)
            with TestClient(main.app) as client:
                health = client.get("/health").json()
                self.assertFalse(health["erp_monitor_enabled"])
                self.assertFalse(health["mobile_reminders_enabled"])
                self.assertFalse(health["erp_cloud_readonly_configured"])
                self.assertEqual(client.get("/erp/status").status_code, 404)
                self.assertEqual(client.get("/mobile/app").status_code, 404)
                self.assertEqual(client.get("/mobile/devices").status_code, 404)

    def test_iso18004_qr_matrix_structure_and_svg_output(self):
        qr = encode_qr_matrix("http://127.0.0.1:8000/mobile/app?pair=abcd1234&code=xyz987token")
        self.assertGreaterEqual(qr.size, 29)
        self.assertEqual(qr.size, 17 + 4 * qr.version)
        # Verify all three 7x7 finder pattern outer frames (top-left, top-right, bottom-left)
        for top, left in ((0, 0), (0, qr.size - 7), (qr.size - 7, 0)):
            for i in range(7):
                self.assertEqual(qr.matrix[top][left + i], 1)
                self.assertEqual(qr.matrix[top + 6][left + i], 1)
                self.assertEqual(qr.matrix[top + i][left], 1)
                self.assertEqual(qr.matrix[top + i][left + 6], 1)
            self.assertEqual(qr.matrix[top + 3][left + 3], 1)
        # Timing strips alternate on row/col 6
        for idx in range(8, qr.size - 8):
            expected = 1 if idx % 2 == 0 else 0
            self.assertEqual(qr.matrix[6][idx], expected)
            self.assertEqual(qr.matrix[idx][6], expected)
        svg = render_qr_svg("https://example.test/pair")
        self.assertTrue(svg.startswith("<svg xmlns="))
        self.assertIn("<rect ", svg)

    def test_erp_store_isolation_reconciliation_and_reminder_cancellation_on_submit(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_file = Path(tmp) / "erp_monitor.db"
            store = ErpMonitorStore(db_path=db_file)
            now = datetime(2026, 12, 10, 8, 0, tzinfo=timezone.utc)
            due1 = (now + timedelta(hours=30)).isoformat()

            # Discover a new assignment automatically
            res1 = reconcile_submissions(
                store,
                origin_url="https://erp.college.edu/portal?token=secret123#hash",
                candidates=[
                    {
                        "title": "DBMS Normalization Lab",
                        "subject": "CS301 Databases",
                        "due_at": due1,
                        "status": "Pending",
                        "url": "https://erp.college.edu/assignments/dbms?sid=leak",
                        "assignment_id": "dbms-lab-1",
                        "cookies": "session=SHOULD_STRIP",
                        "password": "SHOULD_STRIP",
                    }
                ],
                source="local_browser",
                now=now,
            )
            self.assertEqual(res1["new_count"], 1)
            self.assertEqual(res1["origin"], "https://erp.college.edu")
            sub = res1["submissions"][0]
            self.assertEqual(sub["page_url"], "https://erp.college.edu/assignments/dbms")
            self.assertNotIn("leak", sub["page_url"])
            notifs = store.list_notifications(limit=20)
            types = {n["notif_type"] for n in notifs}
            self.assertIn("NEW_ASSIGNMENT", types)
            self.assertIn("REMINDER_24H", types)
            self.assertIn("REMINDER_6H", types)
            self.assertIn("REMINDER_1H", types)

            # Deadline shift cancels stale reminders & notifies DEADLINE_CHANGED
            due2 = (now + timedelta(hours=10)).isoformat()
            res2 = reconcile_submissions(
                store,
                origin_url="https://erp.college.edu/portal",
                candidates=[
                    {
                        "title": "DBMS Normalization Lab",
                        "subject": "CS301 Databases",
                        "due_at": due2,
                        "status": "Pending",
                        "url": "https://erp.college.edu/assignments/dbms",
                        "assignment_id": "dbms-lab-1",
                    }
                ],
                source="local_browser",
                now=now + timedelta(minutes=15),
            )
            self.assertEqual(res2["changed_count"], 1)
            self.assertGreaterEqual(res2["cancelled_reminders"], 3)
            self.assertTrue(any(n["notif_type"] == "DEADLINE_CHANGED" for n in store.list_notifications(limit=30)))

            # Verified completion cancels all remaining pending/scheduled reminders automatically
            res3 = reconcile_submissions(
                store,
                origin_url="https://erp.college.edu/portal",
                candidates=[
                    {
                        "title": "DBMS Normalization Lab",
                        "subject": "CS301 Databases",
                        "due_at": due2,
                        "status": "Submitted",
                        "url": "https://erp.college.edu/assignments/dbms",
                        "assignment_id": "dbms-lab-1",
                    }
                ],
                source="local_browser",
                now=now + timedelta(hours=1),
            )
            self.assertEqual(res3["completed_count"], 1)
            remaining = [
                n
                for n in store.list_notifications(limit=50)
                if n["submission_id"] == sub["id"]
                and n["notif_type"].startswith("REMINDER_")
                and n["status"] in {"SCHEDULED", "PENDING_DELIVERY"}
            ]
            self.assertEqual(remaining, [])

    def test_ssrf_blocks_private_cloud_erp_and_push_targets(self):
        for bad in (
            "http://remote.example/erp.json",
            "https://user:pass@erp.example/api",
            "https://169.254.169.254/latest/meta-data",
            "https://10.0.0.10/api",
            "https://192.168.1.50/erp",
            "https://metadata.google.internal/v1",
            "http://127.0.0.1:9000/erp",
        ):
            with self.assertRaises(ValueError):
                validate_safe_outbound_url(bad, allow_loopback=False)
        self.assertEqual(
            validate_safe_outbound_url("https://ntfy.sh/browser-assistant-test-topic", allow_loopback=False),
            "https://ntfy.sh/browser-assistant-test-topic",
        )
        self.assertEqual(parse_deadline_iso("12 Dec 2026 18:30"), "2026-12-12T18:30:00+05:30")
        self.assertEqual(parse_deadline_iso("12 Dec 2026, 05:00 pm"), "2026-12-12T17:00:00+05:30")
        self.assertEqual(parse_deadline_iso("Due 13 Dec 2026"), "2026-12-13")
        self.assertIsNone(parse_deadline_iso("Start 7 Dec 2026"))
        self.assertIsNone(parse_deadline_iso("Submissions open 12 Dec 2026, 05:00 pm"))

    def test_router_pairing_pwa_test_push_preferences_disconnect_and_scheduler(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "erp_monitor.db"
            isolated_store = ErpMonitorStore(db_path=db_path)
            delivered_webhooks = []

            async def fake_post(url, payload):
                delivered_webhooks.append((url, payload))

                class Resp:
                    status_code = 200

                return Resp()

            async def fake_cloud_fetch():
                return (
                    "https://cloud-erp.example",
                    [
                        {
                            "title": "OS Scheduler Report",
                            "subject": "CS302 OS",
                            "due_at": "2026-12-10T10:00:00Z",
                            "status": "Pending",
                            "url": "https://cloud-erp.example/os/1",
                            "assignment_id": "os-rep-1",
                        }
                    ],
                )

            from mobile_push import dispatch_notification_to_devices as real_dispatch

            async def fake_dispatch(store, notif, **kw):
                return await real_dispatch(store, notif, http_post=fake_post, **kw)

            with patch.dict(
                os.environ,
                {
                    "ERP_MONITOR_ENABLED": "true",
                    "MOBILE_REMINDERS_ENABLED": "true",
                    "ERP_API_TOKEN": "erp-secret-token",
                    "MOBILE_API_TOKEN": "mobile-secret-token",
                    "ERP_MONITOR_DB_PATH": str(db_path),
                    "MOBILE_ALLOW_LOCAL_PUSH_WEBHOOK": "true",
                },
                clear=False,
            ), patch.object(main, "get_erp_store", return_value=isolated_store), patch(
                "erp_mobile_router.dispatch_notification_to_devices",
                side_effect=fake_dispatch,
            ):
                with TestClient(main.app) as client:
                    # 1. Auth required on /erp/* and /mobile admin routes
                    self.assertEqual(client.get("/erp/status").status_code, 401)
                    self.assertEqual(client.get("/mobile/devices").status_code, 401)
                    eh = {"Authorization": "Bearer erp-secret-token"}
                    mh = {"Authorization": "Bearer mobile-secret-token"}

                    # 2. Installable Mobile PWA endpoints load safely
                    self.assertEqual(client.get("/mobile/app").status_code, 200)
                    manifest = client.get("/mobile/app/manifest.webmanifest")
                    self.assertEqual(manifest.status_code, 200)
                    self.assertEqual(manifest.json()["display"], "standalone")
                    sw = client.get("/mobile/app/sw.js")
                    self.assertEqual(sw.status_code, 200)
                    self.assertIn("showNotification", sw.text)

                    # 3. Generate QR code & ephemeral single-use pairing
                    pair_start = client.post("/mobile/pairing/start", headers=mh, json={"device_hint": "Pixel"})
                    self.assertEqual(pair_start.status_code, 200)
                    pdata = pair_start.json()
                    self.assertIn("<svg", pdata["qr_svg"])
                    self.assertIn("/mobile/app?pair=", pdata["pair_url"])

                    # Complete pairing once; replay must be rejected (401)
                    completed = client.post(
                        "/mobile/pairing/complete",
                        json={
                            "pairing_id": pdata["pairing_id"],
                            "code": pdata["code"],
                            "device_name": "Pixel 9",
                            "channel": "http_push",
                            "push_endpoint": "https://ntfy.sh/ba-unit-test-topic",
                        },
                    )
                    self.assertEqual(completed.status_code, 200)
                    dev_info = completed.json()
                    device_id = dev_info["device_id"]
                    device_token = dev_info["device_token"]

                    replay = client.post(
                        "/mobile/pairing/complete",
                        json={"pairing_id": pdata["pairing_id"], "code": pdata["code"], "device_name": "Attacker"},
                    )
                    self.assertEqual(replay.status_code, 401)

                    # 4. Sync local submission automatically
                    synced = client.post(
                        "/erp/sync/local",
                        headers=eh,
                        json={
                            "origin_url": "https://erp.college.edu/portal?sid=123",
                            "items": [
                                {
                                    "title": "Compiler Parser Lab",
                                    "subject": "CS401",
                                    "due_at": (datetime.now(timezone.utc) + timedelta(hours=12)).isoformat(),
                                    "status": "Pending",
                                    "url": "https://erp.college.edu/tasks/parser",
                                }
                            ],
                        },
                    )
                    self.assertEqual(synced.status_code, 200)
                    self.assertEqual(synced.json()["new_count"], 1)

                    # 5. Send Test Notification -> real webhook callback verified
                    test_push = client.post(f"/mobile/devices/{device_id}/test", headers=mh)
                    self.assertEqual(test_push.status_code, 200)
                    self.assertTrue(test_push.json()["delivery"]["delivered"])
                    self.assertEqual(len(delivered_webhooks), 1)
                    self.assertEqual(delivered_webhooks[0][0], "https://ntfy.sh/ba-unit-test-topic")

                    # 6. Scoped device inbox & Preferences update
                    inbox = client.get("/mobile/inbox", headers={"Authorization": f"Bearer {device_token}"})
                    self.assertEqual(inbox.status_code, 200)
                    self.assertEqual(inbox.json()["summary"]["pending_count"], 1)

                    pref_put = client.put(
                        "/mobile/preferences",
                        headers=mh,
                        json={"lead_hours": [48, 12, 2], "daily_summary_hour_utc": 9},
                    )
                    self.assertEqual(pref_put.status_code, 200)
                    self.assertEqual(pref_put.json()["lead_hours"], [48, 12, 2])

                    # 7. Disconnect device revokes device token immediately
                    disc = client.delete(f"/mobile/devices/{device_id}", headers=mh)
                    self.assertEqual(disc.status_code, 200)
                    revoked_inbox = client.get("/mobile/inbox", headers={"Authorization": f"Bearer {device_token}"})
                    self.assertEqual(revoked_inbox.status_code, 401)

            # 8. Laptop-off scheduler tick: respects default-disabled ERP flag first, deduplicates daily summaries, then syncs when enabled
            import asyncio
            day1 = datetime(2026, 12, 10, 9, 5, tzinfo=timezone.utc)
            disabled_tick = asyncio.run(run_scheduler_tick(isolated_store, now=day1, cloud_fetcher=fake_cloud_fetch))
            self.assertFalse(disabled_tick["cloud_synced"])
            self.assertTrue(disabled_tick["daily_summary_queued"])
            # Re-running on same UTC day must deduplicate daily summary
            self.assertFalse(asyncio.run(run_scheduler_tick(isolated_store, now=day1, cloud_fetcher=fake_cloud_fetch))["daily_summary_queued"])

            day2 = datetime(2026, 12, 11, 9, 5, tzinfo=timezone.utc)
            with patch.dict(os.environ, {"ERP_MONITOR_ENABLED": "true", "MOBILE_REMINDERS_ENABLED": "true"}, clear=False):
                tick = asyncio.run(run_scheduler_tick(isolated_store, now=day2, cloud_fetcher=fake_cloud_fetch))
            self.assertTrue(tick["cloud_synced"])
            self.assertTrue(tick["daily_summary_queued"])
            self.assertGreaterEqual(tick["summary"]["overdue_count"] + tick["summary"]["pending_count"], 1)
            self.assertIn("OS Scheduler Report", build_daily_summary(isolated_store, now=day2)["summary_text"])

    def test_web_push_crypto_isolated_gateway_pairing_expiry_and_persistent_scheduler_recovery(self):
        import asyncio
        from web_push_crypto import b64u_encode, generate_vapid_keypair

        with tempfile.TemporaryDirectory() as tmp:
            db_file = Path(tmp) / "erp_monitor.db"
            # Phase A: Create store #1, sync deadline + expired pairing rejection + persistent deadline
            store1 = ErpMonitorStore(db_path=db_file)
            created_at = datetime(2026, 12, 12, 0, 0, tzinfo=timezone.utc)
            sess = store1.create_pairing_session(ttl_seconds=60, now=created_at)
            expired = store1.redeem_pairing_session(
                pairing_id=sess["pairing_id"],
                code=sess["code"],
                device_name="Expired Phone",
                now=created_at + timedelta(seconds=120),
            )
            self.assertIsNone(expired)

            # Pair foreground-only PWA device, verify dispatch honesty (background_push_verified=False)
            sess2 = store1.create_pairing_session(ttl_seconds=300, now=created_at)
            fg_dev = store1.redeem_pairing_session(
                pairing_id=sess2["pairing_id"],
                code=sess2["code"],
                device_name="Open PWA",
                channel="pwa_inbox",
                now=created_at + timedelta(seconds=5),
            )
            self.assertFalse(fg_dev["supports_background_push"])

            due_time = datetime(2026, 12, 13, 6, 0, tzinfo=timezone.utc)
            reconcile_submissions(
                store1,
                origin_url="https://erp.college.edu/portal",
                candidates=[
                    {
                        "title": "Persistent Restart Lab",
                        "subject": "CS405",
                        "due_at": due_time.isoformat(),
                        "status": "Pending",
                        "url": "https://erp.college.edu/labs/405",
                        "assignment_id": "cs405-1",
                    }
                ],
                source="local_browser",
                now=created_at,
            )
            del store1

            # Phase B: Completely new store instance + isolated mobile_gateway app (no legacy routes!)
            sub_kp = generate_vapid_keypair()
            from web_push_crypto import b64u_decode, _export_pkcs8_and_pub, _load_pkcs8_pkey
            pkey = _load_pkcs8_pkey(b64u_decode(sub_kp["private_pkcs8_b64"]))
            try:
                _, raw_pub = _export_pkcs8_and_pub(pkey)
            finally:
                from web_push_crypto import _LIB
                _LIB.EVP_PKEY_free(pkey)

            web_push_calls = []

            async def mock_webpush_post(url, body_bytes, *, headers=None):
                web_push_calls.append((url, body_bytes, headers or {}))

                class R:
                    status_code = 201

                return R()

            env_patch = {
                "ERP_MONITOR_ENABLED": "true",
                "MOBILE_REMINDERS_ENABLED": "true",
                "ERP_API_TOKEN": "gw-erp-tok",
                "MOBILE_API_TOKEN": "gw-mob-tok",
                "ERP_MONITOR_DB_PATH": str(db_file),
            }
            with patch.dict(os.environ, env_patch, clear=False):
                import mobile_gateway
                gw = mobile_gateway.create_mobile_gateway_app()
                with TestClient(gw) as client:
                    # Legacy unrestricted endpoints are completely absent on public mobile gateway!
                    self.assertEqual(client.get("/health").status_code, 404)
                    self.assertEqual(client.get("/history").status_code, 404)
                    self.assertEqual(client.post("/solve", json={"text": "x", "url": "https://x.test"}).status_code, 404)
                    self.assertEqual(client.get("/agent/status").status_code, 404)
                    self.assertEqual(client.get("/gateway/health").json()["legacy_solver_exposed"], False)
                    vk = client.get("/mobile/vapid-public-key")
                    self.assertEqual(vk.status_code, 200)
                    self.assertTrue(len(vk.json()["public_key"]) >= 80)

                    # Upgrade paired device to closed-app web_push subscription
                    upgraded = client.post(
                        "/mobile/devices/subscription",
                        headers={"Authorization": f"Bearer {fg_dev['device_token']}"},
                        json={
                            "channel": "web_push",
                            "subscription": {
                                "endpoint": "https://fcm.googleapis.com/fcm/send/synthetic-sub-id",
                                "keys": {
                                    "p256dh": b64u_encode(raw_pub),
                                    "auth": b64u_encode(os.urandom(16)),
                                },
                            },
                        },
                    )
                    self.assertEqual(upgraded.status_code, 200)
                    self.assertEqual(upgraded.json()["channel"], "web_push")
                    self.assertTrue(upgraded.json()["supports_background_push"])

                # Simulate external cron hitting tick at 6h before deadline on reloaded DB store2
                store2 = ErpMonitorStore(db_path=db_file)
                tick = asyncio.run(
                    run_scheduler_tick(
                        store2,
                        now=datetime(2026, 12, 13, 0, 5, tzinfo=timezone.utc),
                        http_post=mock_webpush_post,
                    )
                )
                self.assertGreaterEqual(tick["promoted_reminders"], 1)
                self.assertGreaterEqual(tick["delivered_notifications"], 1)
                self.assertGreaterEqual(len(web_push_calls), 1)
                endpoint_url, pkt_bytes, wp_headers = web_push_calls[0]
                self.assertEqual(endpoint_url, "https://fcm.googleapis.com/fcm/send/synthetic-sub-id")
                self.assertEqual(wp_headers.get("Content-Encoding"), "aes128gcm")
                self.assertTrue(wp_headers.get("Authorization", "").startswith("vapid t="))
                self.assertGreater(len(pkt_bytes), 86)

    def test_mobile_gateway_and_scoped_routes_coexist_with_server_api_token_and_same_origin_pwa(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_file = Path(tmp) / "gw_auth.db"
            env_patch = {
                "SERVER_API_TOKEN": "master-srv-tok",
                "ERP_API_TOKEN": "scoped-erp-tok",
                "MOBILE_API_TOKEN": "scoped-mob-tok",
                "ERP_MONITOR_ENABLED": "true",
                "MOBILE_REMINDERS_ENABLED": "true",
                "ERP_MONITOR_DB_PATH": str(db_file),
                "SERVER_ALLOWED_HOSTS": "198.51.100.10",
            }
            with patch.dict(os.environ, env_patch, clear=False):
                import mobile_gateway
                gw = mobile_gateway.create_mobile_gateway_app()
                with TestClient(gw) as client:
                    # Public gateway health and PWA shell assets load without SERVER_API_TOKEN
                    self.assertEqual(client.get("/gateway/health").status_code, 200)
                    for asset in ("/mobile/app", "/mobile/app/manifest.webmanifest", "/mobile/app/icon.svg", "/mobile/app/sw.js", "/mobile/vapid-public-key"):
                        self.assertEqual(client.get(asset).status_code, 200, asset)

                    # Scoped routes reject missing or wrong (even master) bearer tokens, and accept their scoped token
                    self.assertEqual(client.get("/erp/submissions", headers={"Authorization": "Bearer master-srv-tok"}).status_code, 401)
                    self.assertEqual(client.get("/erp/submissions", headers={"Authorization": "Bearer scoped-erp-tok"}).status_code, 200)
                    self.assertEqual(client.get("/mobile/devices", headers={"Authorization": "Bearer master-srv-tok"}).status_code, 401)
                    self.assertEqual(client.get("/mobile/devices", headers={"Authorization": "Bearer scoped-mob-tok"}).status_code, 200)

                    # Start pairing and complete over LAN HTTPS host with matching same-origin header
                    pair = client.post(
                        "/mobile/pairing/start",
                        headers={"Authorization": "Bearer scoped-mob-tok"},
                        json={"device_hint": "Phone", "base_url": "https://198.51.100.10:8443"},
                    )
                    self.assertEqual(pair.status_code, 200)
                    pdata = pair.json()

                    # Cross-site Origin stays blocked (403)
                    evil = client.post(
                        "/mobile/pairing/complete",
                        headers={"Host": "198.51.100.10:8443", "Origin": "https://evil.example"},
                        json={"pairing_id": pdata["pairing_id"], "code": pdata["code"]},
                    )
                    self.assertEqual(evil.status_code, 403)

                    # Same-origin LAN HTTPS Origin succeeds on /mobile/pairing/complete
                    ok = client.post(
                        "/mobile/pairing/complete",
                        headers={"Host": "198.51.100.10:8443", "Origin": "https://198.51.100.10:8443"},
                        json={"pairing_id": pdata["pairing_id"], "code": pdata["code"], "device_name": "LAN Phone"},
                    )
                    self.assertEqual(ok.status_code, 200)
                    dev_tok = ok.json()["device_token"]
                    self.assertTrue(dev_tok)
                    inbox = client.get("/mobile/inbox", headers={"Authorization": f"Bearer {dev_tok}"})
                    self.assertEqual(inbox.status_code, 200)

                    # Legacy /solve stays non-existent even with SERVER_API_TOKEN
                    self.assertEqual(
                        client.post("/solve", headers={"Authorization": "Bearer master-srv-tok"}, json={"text": "x"}).status_code,
                        404,
                    )

    def test_qr_format_bits_follow_iso18004_msb_lsb_positions_across_versions(self):
        from mobile_qr import encode_qr_matrix

        for payload_len in (12, 48, 90, 140, 200):
            res = encode_qr_matrix("https://gw.example/" + ("a" * (payload_len - 19)))
            m = res.matrix
            n = res.size
            # Read Strip 1 MSB->LSB: (8,0..5), (8,7), (8,8), (7,8), (5..0,8)
            coords1 = (
                [(8, c) for c in range(6)]
                + [(8, 7), (8, 8), (7, 8)]
                + [(r, 8) for r in range(5, -1, -1)]
            )
            # Read Strip 2 MSB->LSB: (n-1..n-7,8), (8,n-8..n-1)
            coords2 = [(r, 8) for r in range(n - 1, n - 8, -1)] + [(8, c) for c in range(n - 8, n)]
            fmt1 = 0
            for r, c in coords1:
                fmt1 = (fmt1 << 1) | m[r][c]
            fmt2 = 0
            for r, c in coords2:
                fmt2 = (fmt2 << 1) | m[r][c]
            self.assertEqual(fmt1, fmt2, f"Strips mismatch at len={payload_len}")
            unmasked = fmt1 ^ 0x5412
            # ECC-L indicator is top 2 bits == 01 (bits 14..13)
            self.assertEqual((unmasked >> 13) & 0b11, 0b01)
            # Verify BCH(15,5) generator 0x537 division leaves zero syndrome
            rem = unmasked
            for shift in range(4, -1, -1):
                if (rem >> (shift + 10)) & 1:
                    rem ^= 0x537 << shift
            self.assertEqual(rem, 0)

    def test_libsql_remote_persistence_db_vapid_and_gateway_cors_across_container_restarts(self):
        import asyncio
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        import sqlite3
        from threading import Lock, Thread
        from erp_store import _encode_hrana_arg, _decode_hrana_cell
        from mobile_push import run_scheduler_tick
        from web_push_crypto import b64u_decode, b64u_encode, generate_vapid_keypair, _export_pkcs8_and_pub, _load_pkcs8_pkey, _LIB

        with tempfile.TemporaryDirectory() as tmp:
            backend_sqlite = Path(tmp) / "remote_turso_backing.db"
            tx_lock = Lock()
            sessions: dict[str, sqlite3.Connection] = {}

            class MockHranaHandler(BaseHTTPRequestHandler):
                def log_message(self, *_args):
                    pass

                def do_POST(self):
                    if self.path != "/v2/pipeline":
                        self.send_response(404)
                        self.end_headers()
                        return
                    if self.headers.get("Authorization") != "Bearer libsql-test-jwt":
                        self.send_response(401)
                        self.end_headers()
                        return
                    length = int(self.headers.get("Content-Length") or 0)
                    req_body = json.loads(self.rfile.read(length).decode("utf-8"))
                    baton = req_body.get("baton") or secrets.token_hex(8)
                    results = []
                    close_after = False
                    with tx_lock:
                        conn = sessions.get(baton)
                        if conn is None:
                            conn = sqlite3.connect(backend_sqlite, isolation_level=None, check_same_thread=False)
                            sessions[baton] = conn
                        for item in req_body.get("requests") or []:
                            if item.get("type") == "close":
                                close_after = True
                                results.append({"type": "ok", "response": {"type": "close"}})
                                continue
                            stmt = item.get("stmt") or {}
                            sql = stmt.get("sql", "")
                            args = tuple(_decode_hrana_cell(a) for a in (stmt.get("args") or []))
                            try:
                                cur = conn.execute(sql, args)
                                cols = [{"name": d[0], "decltype": ""} for d in (cur.description or [])]
                                rows = [[_encode_hrana_arg(v) for v in r] for r in cur.fetchall()]
                                results.append({
                                    "type": "ok",
                                    "response": {
                                        "type": "execute",
                                        "result": {
                                            "cols": cols,
                                            "rows": rows,
                                            "affected_row_count": max(0, cur.rowcount),
                                        },
                                    },
                                })
                            except Exception as exc:
                                results.append({"type": "error", "error": {"message": str(exc)}})
                        if close_after:
                            conn.close()
                            sessions.pop(baton, None)
                    resp_bytes = json.dumps({"baton": None if close_after else baton, "results": results}).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(resp_bytes)))
                    self.end_headers()
                    self.wfile.write(resp_bytes)

            srv = ThreadingHTTPServer(("127.0.0.1", 0), MockHranaHandler)
            srv_thread = Thread(target=srv.serve_forever, daemon=True)
            srv_thread.start()
            try:
                libsql_url = f"http://127.0.0.1:{srv.server_port}"
                # SSRF: private remote libSQL blocked unless loopback opt-in explicitly enabled for local test
                with patch.dict(os.environ, {"ERP_LIBSQL_URL": "https://169.254.169.254", "ERP_ALLOW_LOCAL_LIBSQL": "false"}, clear=False):
                    bad_store = ErpMonitorStore()
                    with self.assertRaises(ValueError):
                        _ = bad_store.libsql_url

                sub_kp = generate_vapid_keypair()
                pkey = _load_pkcs8_pkey(b64u_decode(sub_kp["private_pkcs8_b64"]))
                try:
                    _, raw_pub = _export_pkcs8_and_pub(pkey)
                finally:
                    _LIB.EVP_PKEY_free(pkey)

                env_c1 = {
                    "ERP_MONITOR_ENABLED": "true",
                    "MOBILE_REMINDERS_ENABLED": "true",
                    "ERP_API_TOKEN": "cloud-erp-secret",
                    "MOBILE_API_TOKEN": "cloud-mob-secret",
                    "ERP_LIBSQL_URL": libsql_url,
                    "ERP_LIBSQL_AUTH_TOKEN": "libsql-test-jwt",
                    "ERP_ALLOW_LOCAL_LIBSQL": "true",
                    "ERP_MONITOR_DB_PATH": str(Path(tmp) / "ephemeral_c1" / "unused.db"),
                    "RENDER_EXTERNAL_HOSTNAME": "ba-gateway.onrender.com",
                    "MOBILE_PUBLIC_BASE_URL": "https://ba-gateway.onrender.com",
                }
                ext_origin = "chrome-extension://" + ("a" * 32)
                with patch.dict(os.environ, env_c1, clear=False):
                    import mobile_gateway
                    gw1 = mobile_gateway.create_mobile_gateway_app()
                    with TestClient(gw1, base_url="https://ba-gateway.onrender.com") as c1:
                        gh = c1.get("/gateway/health").json()
                        self.assertEqual(gh["persistent_storage_mode"], "libsql_https")

                        # Extension CORS preflight succeeds strictly for chrome-extension:// origins
                        pre = c1.options(
                            "/erp/sync/local",
                            headers={"Host": "ba-gateway.onrender.com", "Origin": ext_origin},
                        )
                        self.assertEqual(pre.status_code, 204)
                        self.assertEqual(pre.headers.get("access-control-allow-origin"), ext_origin)

                        vk1 = c1.get("/mobile/vapid-public-key").json()["public_key"]

                        due_time = datetime(2026, 12, 20, 12, 0, tzinfo=timezone.utc)
                        sync1 = c1.post(
                            "/erp/sync/local",
                            headers={"Authorization": "Bearer cloud-erp-secret", "Origin": ext_origin},
                            json={
                                "origin_url": "https://erp.university.edu/tasks?sid=1",
                                "items": [
                                    {
                                        "title": "Cloud Persistent Project",
                                        "subject": "CS500",
                                        "due_at": due_time.isoformat(),
                                        "status": "Pending",
                                    }
                                ],
                            },
                        )
                        self.assertEqual(sync1.status_code, 200)
                        self.assertEqual(sync1.headers.get("access-control-allow-origin"), ext_origin)

                        # Reverse-proxy X-Forwarded-Proto: https produces HTTPS QR pairing URL cleanly
                        ps = c1.post(
                            "/mobile/pairing/start",
                            headers={"Authorization": "Bearer cloud-mob-secret", "X-Forwarded-Proto": "https"},
                            json={"device_hint": "Cloud Phone"},
                        )
                        self.assertEqual(ps.status_code, 200)
                        self.assertTrue(ps.json()["pair_url"].startswith("https://ba-gateway.onrender.com/mobile/app?pair="))
                        pc = c1.post(
                            "/mobile/pairing/complete",
                            headers={"Origin": "https://ba-gateway.onrender.com"},
                            json={
                                "pairing_id": ps.json()["pairing_id"],
                                "code": ps.json()["code"],
                                "device_name": "Render Phone",
                                "channel": "web_push",
                                "subscription": {
                                    "endpoint": "https://fcm.googleapis.com/fcm/send/render-phone-1",
                                    "keys": {"p256dh": b64u_encode(raw_pub), "auth": b64u_encode(os.urandom(16))},
                                },
                            },
                        )
                        self.assertEqual(pc.status_code, 200)

                # Container #2 wakes up with brand new ephemeral filesystem (no local sqlite file, no vapid JSON)
                env_c2 = {
                    **env_c1,
                    "ERP_MONITOR_DB_PATH": str(Path(tmp) / "ephemeral_c2" / "unused.db"),
                }
                delivered = []

                async def mock_post(url, body_bytes, *, headers=None):
                    delivered.append((url, body_bytes, headers))

                    class Resp:
                        status_code = 201

                    return Resp()

                with patch.dict(os.environ, env_c2, clear=False):
                    gw2 = mobile_gateway.create_mobile_gateway_app()
                    with TestClient(gw2, base_url="https://ba-gateway.onrender.com") as c2:
                        # Exact same VAPID public key survived container restart via libSQL system_kv!
                        vk2 = c2.get("/mobile/vapid-public-key").json()["public_key"]
                        self.assertEqual(vk1, vk2)
                        status2 = c2.get("/erp/status", headers={"Authorization": "Bearer cloud-erp-secret"}).json()
                        self.assertEqual(status2["persistent_storage_mode"], "libsql_https")
                        self.assertEqual(status2["counts"]["pending"], 1)

                    store2 = ErpMonitorStore()
                    tick = asyncio.run(
                        run_scheduler_tick(
                            store2,
                            now=datetime(2026, 12, 20, 6, 5, tzinfo=timezone.utc),
                            http_post=mock_post,
                        )
                    )
                    self.assertGreaterEqual(tick["delivered_notifications"], 1)
                    self.assertGreaterEqual(len(delivered), 2)
                    self.assertEqual(delivered[0][0], "https://fcm.googleapis.com/fcm/send/render-phone-1")
                    self.assertEqual(delivered[0][2].get("Content-Encoding"), "aes128gcm")
            finally:
                srv.shutdown()
                srv.server_close()

    def test_prepare_cloud_gateway_generates_isolated_credentials_without_leaking_secrets(self):
        import io
        from contextlib import redirect_stdout
        sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
        import prepare_cloud_gateway

        with tempfile.TemporaryDirectory() as tmp:
            out_env = Path(tmp) / "cloud" / "gateway-cloud.env"
            prepare_cloud_gateway.prepare_cloud_env(out_env)
            text = out_env.read_text(encoding="utf-8")
            self.assertIn("ERP_API_TOKEN=", text)
            self.assertIn("MOBILE_API_TOKEN=", text)
            self.assertIn("MOBILE_VAPID_PUBLIC_KEY=", text)
            self.assertIn("MOBILE_VAPID_PRIVATE_PKCS8_B64=", text)
            buf = io.StringIO()
            with redirect_stdout(buf):
                with patch.object(prepare_cloud_gateway, "prepare_cloud_env", return_value=out_env):
                    prepare_cloud_gateway.main()
            self.assertIn('"secrets_printed": false', buf.getvalue())
            self.assertNotIn("PRIVATE", buf.getvalue())

    def test_scheduler_concurrency_lease_dedupe_and_error_privacy(self):
        import asyncio

        with tempfile.TemporaryDirectory() as tmp:
            store = ErpMonitorStore(db_path=Path(tmp) / "conc.db")
            store.update_preferences({"daily_summary_hour_utc": 9})
            now = datetime(2026, 12, 15, 9, 5, tzinfo=timezone.utc)
            sess = store.create_pairing_session(now=now)
            store.redeem_pairing_session(
                pairing_id=sess["pairing_id"],
                code=sess["code"],
                device_name="Phone A",
                channel="http_push",
                push_endpoint="https://ntfy.sh/ba-conc-topic",
                now=now,
            )
            # Duplicate dedupe_key inserts are silently ignored (zero duplicates / zero IntegrityError)
            n1 = store.queue_notification(
                notif_type="REMINDER_6H",
                title="OS Lab",
                body="Due in 6h",
                dedupe_key="conc-unique-1",
                status="PENDING_DELIVERY",
                now=now,
            )
            n2 = store.queue_notification(
                notif_type="REMINDER_6H",
                title="OS Lab",
                body="Due in 6h",
                dedupe_key="conc-unique-1",
                status="PENDING_DELIVERY",
                now=now,
            )
            self.assertIsNotNone(n1)
            self.assertIsNone(n2)

            # Stale expired lock recovery works cleanly
            stale_owner = store.acquire_scheduler_lock("reminder_tick", ttl_seconds=10, now=now - timedelta(seconds=120))
            self.assertIsNotNone(stale_owner)

            sent_titles = []

            async def slow_push(url, payload, *, headers=None):
                await asyncio.sleep(0.06)
                sent_titles.append(payload["title"])

                class Ok:
                    status_code = 200

                return Ok()

            async def boom_cloud():
                synthetic_groq = "gsk_" + ("a" * 24)
                raise RuntimeError(f"Upstream failed with super-secret-libsql-jwt-999 and {synthetic_groq}")

            async def run_parallel():
                with patch.dict(
                    os.environ,
                    {
                        "ERP_MONITOR_ENABLED": "true",
                        "MOBILE_REMINDERS_ENABLED": "true",
                        "ERP_LIBSQL_AUTH_TOKEN": "super-secret-libsql-jwt-999",
                    },
                    clear=False,
                ):
                    return await asyncio.gather(
                        run_scheduler_tick(store, now=now, cloud_fetcher=boom_cloud, http_post=slow_push),
                        run_scheduler_tick(store, now=now, cloud_fetcher=boom_cloud, http_post=slow_push),
                        run_scheduler_tick(store, now=now, cloud_fetcher=boom_cloud, http_post=slow_push),
                    )

            outcomes = asyncio.run(run_parallel())
            winners = [o for o in outcomes if not o["skipped_concurrent_tick"]]
            skipped = [o for o in outcomes if o["skipped_concurrent_tick"]]
            self.assertEqual(len(winners), 1)
            self.assertEqual(len(skipped), 2)
            # Zero leaked tokens in cloud_error & zero duplicate push deliveries across concurrent ticks
            self.assertNotIn("super-secret-libsql-jwt-999", winners[0]["cloud_error"])
            self.assertNotIn("gsk_", winners[0]["cloud_error"])
            self.assertEqual(len(sent_titles), 2)  # 1 scheduled reminder + 1 daily summary for 09:05 UTC, each once!

    def test_sidus_status_classification_kolkata_deadlines_spa_dedupe_and_legacy_db_migration(self):
        import sqlite3
        from erp_extractor import get_default_erp_timezone, normalize_submission_status

        ist = get_default_erp_timezone()
        now_ist = datetime(2026, 12, 13, 14, 0, tzinfo=ist)

        # Negative and ambiguous statuses must NEVER become SUBMITTED
        self.assertEqual(normalize_submission_status("Not submitted", "2026-12-20", now=now_ist), "PENDING")
        self.assertEqual(normalize_submission_status("Not submitted", "2026-12-10", now=now_ist), "OVERDUE")
        self.assertEqual(normalize_submission_status("Result not published", "2026-12-20", now=now_ist), "PENDING")
        self.assertEqual(normalize_submission_status("Unpublished", "2026-12-20", now=now_ist), "PENDING")
        self.assertEqual(normalize_submission_status("Ongoing", "2026-12-13", now=now_ist), "PENDING")
        self.assertEqual(normalize_submission_status("Upcoming", "2026-12-18", now=now_ist), "PENDING")
        self.assertEqual(normalize_submission_status("Missed", "2026-12-10", now=now_ist), "OVERDUE")
        self.assertEqual(normalize_submission_status("Submitted", "2026-12-10", now=now_ist), "SUBMITTED")
        self.assertEqual(normalize_submission_status("Result published", "2026-12-10", now=now_ist), "SUBMITTED")

        # Unknown / ambiguous statuses preserved without guessing
        self.assertEqual(normalize_submission_status("Under Review", "2026-12-20", now=now_ist), "UNKNOWN")
        self.assertEqual(normalize_submission_status("", "2026-12-20", now=now_ist), "UNKNOWN")

        with tempfile.TemporaryDirectory() as tmp:
            # Verify safe idempotent migration from legacy 3-status CHECK schema without dropping rows or notifications
            db_path = Path(tmp) / "legacy_upgrade.db"
            conn = sqlite3.connect(db_path)
            conn.executescript(
                """
                CREATE TABLE erp_submissions (
                    id TEXT PRIMARY KEY,
                    origin TEXT NOT NULL,
                    assignment_key TEXT NOT NULL,
                    title TEXT NOT NULL,
                    subject TEXT NOT NULL DEFAULT '',
                    due_at TEXT,
                    raw_deadline_text TEXT NOT NULL DEFAULT '',
                    status TEXT NOT NULL CHECK(status IN ('PENDING', 'SUBMITTED', 'OVERDUE')),
                    source TEXT NOT NULL,
                    page_url TEXT NOT NULL,
                    details_json TEXT NOT NULL DEFAULT '{}',
                    first_seen_at TEXT NOT NULL,
                    last_seen_at TEXT NOT NULL,
                    completed_at TEXT,
                    updated_at TEXT NOT NULL,
                    UNIQUE(origin, assignment_key)
                );
                CREATE TABLE erp_notifications (
                    id TEXT PRIMARY KEY,
                    dedupe_key TEXT UNIQUE,
                    submission_id TEXT,
                    notif_type TEXT NOT NULL,
                    title TEXT NOT NULL,
                    body TEXT NOT NULL,
                    due_at TEXT,
                    status TEXT NOT NULL CHECK(status IN ('SCHEDULED', 'PENDING_DELIVERY', 'DELIVERED', 'CANCELLED', 'FAILED')),
                    channel TEXT NOT NULL DEFAULT 'all',
                    scheduled_for TEXT NOT NULL,
                    delivered_at TEXT,
                    delivery_detail TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL,
                    FOREIGN KEY(submission_id) REFERENCES erp_submissions(id) ON DELETE CASCADE
                );
                INSERT INTO erp_submissions VALUES (
                    'sub1', 'https://www.sidus.net', 'k1', 'Existing Task', 'CS101',
                    '2026-12-20T17:00:00+05:30', '20 Dec 2026 05:00 pm', 'PENDING',
                    'local_browser', 'https://www.sidus.net/modules/assessments/assessments', '{}',
                    '2026-12-09T00:00:00+00:00', '2026-12-09T00:00:00+00:00', NULL, '2026-12-09T00:00:00+00:00'
                );
                INSERT INTO erp_notifications VALUES (
                    'notif1', 'rem:sub1:24', 'sub1', 'REMINDER_24H', 'Reminder', 'Body',
                    '2026-12-20T17:00:00+05:30', 'SCHEDULED', 'all', '2026-12-19T11:30:00+00:00',
                    NULL, '', '2026-12-09T00:00:00+00:00'
                );
                """
            )
            conn.close()

            store = ErpMonitorStore(db_path=db_path)
            # Pre-existing submission & linked notification survive migration intact
            existing = store.get_submission_by_key("https://www.sidus.net", "k1")
            self.assertIsNotNone(existing)
            self.assertEqual(len(store.list_notifications(limit=10)), 1)

            # Date-only deadline keeps date-only ISO without inventing time + UNKNOWN status saves safely
            res = reconcile_submissions(
                store,
                origin_url="https://www.sidus.net/modules/assessments/assessments",
                candidates=[
                    {
                        "title": "Lab Assignment 4",
                        "subject": "Data Structures (CS201)",
                        "due_at": "16 Dec 2026",
                        "status": "Ongoing",
                        "url": "https://www.sidus.net/modules/assessments/assessments",
                    },
                    {
                        "title": "Special Evaluation",
                        "subject": "Seminar (CS499)",
                        "due_at": "20 Dec 2026",
                        "status": "Under Review",
                        "url": "https://www.sidus.net/modules/assessments/assessments",
                    },
                ],
                source="local_browser",
                now=now_ist,
            )
            self.assertEqual(res["new_count"], 1)
            self.assertEqual(res["completed_count"], 0)
            subs = {s["title"]: s for s in store.list_submissions(limit=20)}
            self.assertEqual(subs["Lab Assignment 4"]["due_at"], "2026-12-16")
            self.assertFalse(subs["Lab Assignment 4"]["details"]["due_time_known"])
            self.assertEqual(subs["Lab Assignment 4"]["details"]["timezone"], "Asia/Kolkata")
            self.assertEqual(subs["Special Evaluation"]["status"], "UNKNOWN")
            self.assertEqual(subs["Special Evaluation"]["details"]["raw_status"], "Under Review")

            # SPA navigation to another course on same URL preserves Course 1 without dropping it
            res_course2 = reconcile_submissions(
                store,
                origin_url="https://www.sidus.net/modules/assessments/assessments",
                candidates=[
                    {
                        "title": "Matrix Quiz 1",
                        "subject": "Linear Algebra (MA102)",
                        "due_at": "15 Dec 2026, 05:00 pm",
                        "status": "Not submitted",
                        "url": "https://www.sidus.net/modules/assessments/assessments",
                    }
                ],
                source="local_browser",
                now=now_ist + timedelta(minutes=2),
            )
            self.assertEqual(res_course2["new_count"], 1)
            subs_after = {s["title"]: s for s in store.list_submissions(limit=20)}
            self.assertIn("Lab Assignment 4", subs_after)
            self.assertEqual(subs_after["Matrix Quiz 1"]["due_at"], "2026-12-15T17:00:00+05:30")
            self.assertTrue(subs_after["Matrix Quiz 1"]["details"]["due_time_known"])
            self.assertEqual(subs_after["Matrix Quiz 1"]["status"], "PENDING")

            # Reminders for date-only deadline never invent hourly 6h/1h cutoffs; use honest REMINDER_DATE
            rem_types = [
                n["notif_type"]
                for n in store.list_notifications(limit=50)
                if n["submission_id"] == subs["Lab Assignment 4"]["id"]
            ]
            self.assertIn("REMINDER_DATE", rem_types)
            self.assertNotIn("REMINDER_6H", rem_types)
            self.assertNotIn("REMINDER_1H", rem_types)

            # Resolving UNKNOWN -> PENDING with unchanged due date MUST schedule reminders cleanly
            res_resolved = reconcile_submissions(
                store,
                origin_url="https://www.sidus.net/modules/assessments/assessments",
                candidates=[
                    {
                        "title": "Special Evaluation",
                        "subject": "Seminar (CS499)",
                        "due_at": "20 Dec 2026",
                        "status": "Not submitted",
                        "url": "https://www.sidus.net/modules/assessments/assessments",
                    }
                ],
                source="local_browser",
                now=now_ist + timedelta(minutes=5),
            )
            self.assertEqual(res_resolved["new_count"], 1)
            resolved_rems = [
                n["notif_type"]
                for n in store.list_notifications(limit=50)
                if n["submission_id"] == subs["Special Evaluation"]["id"]
            ]
            self.assertIn("REMINDER_DATE", resolved_rems)


if __name__ == "__main__":
    unittest.main()
