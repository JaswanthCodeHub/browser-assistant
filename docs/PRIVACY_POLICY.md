# Browser Assistant Privacy Policy

**Last updated:** 2026-12-31

Browser Assistant is a Chrome Manifest V3 extension with an accompanying Python backend for analyzing multiple-choice questions, coding exercises, and authorized webpage tasks.

## 1. Data Processed

When you explicitly trigger a scan or action, Browser Assistant processes:
- **Page text & code snippets** extracted from the active tab you scan.
- **Current page URL** (used for context and local history display).
- **Visible-tab screenshots** only when you trigger a Vision Scan.

## 2. How Data Is Used

- Extracted text/images are sent solely to your configured backend URL (default `http://127.0.0.1:8000`) and then to the AI provider configured on that backend (Groq, Google Gemini, or local Ollama) to generate answers.
- Scan history is stored locally in SQLite (`server/scan_history.db`, capped at 100 entries) and can be deleted via **Clear History**.
- Browser Assistant **does not sell user data**, does not run third-party ad trackers, and does not transmit data without user action.

## 3. Third-Party Services

Depending on your backend configuration:
- **Groq** / **Google Gemini** (cloud AI inference; subject to their respective privacy policies).
- **Ollama** (local inference; stays on your device/host).

## 4. Storage & Retention

- Extension settings (`assistantBackendUrl`, `assistantBackendToken`, preferences) reside in `chrome.storage.local`.
- Removing the extension clears local browser storage. Stop the backend and remove `server/scan_history.db` (and `-wal`/`-shm` files) to remove saved scan history.

## 5. Security & Contact

- Configure `SERVER_API_TOKEN` / `SERVER_ALLOWED_EXTENSION_IDS` and HTTPS on any hosted backend.
- Report security issues privately as described in [SECURITY.md](../SECURITY.md).
