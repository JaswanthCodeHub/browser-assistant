import sys
import os
from pathlib import Path
import tempfile
import json
from unittest.mock import patch

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parent

# Add server to path
sys.path.insert(0, str(Path(__file__).parent / 'server'))

import main
from main import app, LANGUAGE_NAMES
from starlette.testclient import TestClient
import tree_sitter_language_pack as tslp

def _run_checks():
    print("=" * 60)
    print("RUNNING COMPREHENSIVE SYSTEM VERIFICATION FOR BROWSER-ASSISTANT")
    print("=" * 60)

    # 1. Test Client and Lifespan
    print("\n[1/5] Testing FastAPI Lifespan & Core Endpoints...")
    with TestClient(app) as client:
        # /health
        res = client.get("/health")
        assert res.status_code == 200, f"/health failed: {res.status_code}"
        health_data = res.json()
        print(f"  [+] /health OK: status={health_data.get('status')}, version={health_data.get('version')}")
        print(f"      Groq configured: {health_data.get('groq_configured')}")
        print(f"      Ollama model: {health_data.get('ollama_model')}")

        # /extension-release
        res = client.get("/extension-release")
        assert res.status_code == 200, f"/extension-release failed: {res.status_code}"
        ext_ver = res.json().get('version')
        expected_version = json.loads((ROOT / 'extension' / 'manifest.json').read_text(encoding='utf-8'))['version']
        assert ext_ver == expected_version, f"Unexpected version: {ext_ver}"
        print(f"  [+] /extension-release OK: version={ext_ver}")

        # /practice
        res = client.get("/practice")
        assert res.status_code == 200, f"/practice failed: {res.status_code}"
        assert "quiz" in res.text.lower() or "practice" in res.text.lower()
        print(f"  [+] /practice HTML fixture OK ({len(res.text)} bytes)")

        # No isolated runner exists; generated code must never execute on the host.
        res_exec = client.post("/execute", json={"code": "print(10 + 20)", "language": "python"})
        assert res_exec.status_code == 503, f"Unsafe execution was accepted: {res_exec.status_code}"
        assert res_exec.json()['detail']['code'] == 'execution_unavailable'
        assert health_data['code_execution'] is False
        print("  [+] /execute correctly reports that isolated execution is unavailable")

        # /history (GET, POST, DELETE)
        print("\n[2/5] Testing Scan History SQLite Operations...")
        res = client.get("/history")
        assert res.status_code == 200, f"/history GET failed: {res.status_code}"
        print(f"  [+] /history GET OK: {len(res.json().get('items', []))} items found")

        post_entry = {
            "scan_type": "text",
            "url": "http://localhost:8000/practice",
            "provider": "test_verification",
            "results": "[{\"type\": \"mcq\", \"question\": \"What is 2+2?\", \"answer\": \"4\"}]",
            "language": "python"
        }
        res_post = client.post("/history", json=post_entry)
        assert res_post.status_code == 201, f"/history POST failed: {res_post.status_code} {res_post.text}"
        created_id = res_post.json().get("id")
        print(f"  [+] /history POST OK: inserted record id={created_id}")

        res_check = client.get("/history")
        items = res_check.json().get("items", [])
        assert any(it.get("id") == created_id for it in items), "Inserted record not found"
        print(f"  [+] /history verification OK: item confirmed in SQLite database")

        res_del = client.delete("/history")
        assert res_del.status_code == 204, f"/history DELETE failed: {res_del.status_code}"
        print(f"  [+] /history DELETE OK: cleared test records")

    # 3. Test Tree-sitter parsers
    print("\n[3/5] Testing Tree-Sitter Syntax Parsers...")
    for lang in LANGUAGE_NAMES:
        if lang == 'web':
            continue
        try:
            tslp.get_parser(lang)
            print(f"  [+] Parser for '{lang}': OK")
        except Exception as e:
            print(f"  [-] Parser for '{lang}': FAILED ({e})")
            raise

    # 4. Test Chrome Extension Manifest & Files
    print("\n[4/5] Testing Chrome Extension Manifest & Components...")
    ext_dir = Path(__file__).parent / 'extension'
    manifest_file = ext_dir / 'manifest.json'
    assert manifest_file.exists(), "manifest.json missing!"
    with open(manifest_file, 'r', encoding='utf-8') as f:
        manifest = json.load(f)
    print(f"  [+] Extension Manifest: Name='{manifest['name']}', Version={manifest['version']}")

    # Check all scripts referenced in manifest
    js_files = manifest.get('content_scripts', [{}])[0].get('js', [])
    for js in js_files:
        p = ext_dir / js
        assert p.exists(), f"Content script {js} missing!"
        print(f"  [+] Content script '{js}': verified exists ({p.stat().st_size} bytes)")

    bg = manifest.get('background', {}).get('service_worker')
    assert (ext_dir / bg).exists(), f"Service worker {bg} missing!"
    print(f"  [+] Service worker '{bg}': verified exists")

    popup = manifest.get('action', {}).get('default_popup')
    assert (ext_dir / popup).exists(), f"Popup {popup} missing!"
    print(f"  [+] Popup '{popup}': verified exists")

    # 5. Local Security & Host Guard Verification
    print("\n[5/5] Testing Local Security Middleware (DNS Rebinding & Cross-Site Guards)...")
    with TestClient(app) as client:
        # Authorized host: localhost
        res_auth = client.get("/health", headers={"host": "127.0.0.1:8000"})
        assert res_auth.status_code == 200, "127.0.0.1 should be allowed"

        # Unauthorized host: evil.com
        res_evil = client.get("/health", headers={"host": "evil.com"})
        assert res_evil.status_code == 400, "evil.com should be rejected by local_browser_guard"
        print("  [+] Security guard correctly blocked unauthorized host 'evil.com' (400 Bad Request)")

        # Unauthorized origin
        res_evil_orig = client.get("/health", headers={"host": "127.0.0.1:8000", "origin": "https://attacker.com"})
        assert res_evil_orig.status_code == 403, "attacker.com origin should be rejected"
        print("  [+] Security guard correctly blocked untrusted origin 'https://attacker.com' (403 Forbidden)")

    print("\n" + "=" * 60)
    print("OFFLINE SYSTEM CHECKS PASSED (live providers and answer accuracy not tested)")
    print("=" * 60)


def run_tests():
    """Use disposable storage; never clear or modify the user's scan history."""
    cache = ROOT / '.cache'
    cache.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='system-test-', dir=cache) as temp:
        with patch.object(main, 'HISTORY_DB_PATH', Path(temp) / 'history.db'), \
             patch.object(main, '_groq_clients', []):
            _run_checks()


if __name__ == '__main__':
    run_tests()
