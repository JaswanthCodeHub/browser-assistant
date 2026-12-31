# Browser Assistant Privacy Policy

**Last updated:** 2026-12-31

Browser Assistant is a Chrome Manifest V3 extension with an accompanying Python backend for analyzing multiple-choice questions, coding exercises, and authorized webpage tasks.

## 1. Data Processed

When you explicitly trigger a scan or action, Browser Assistant processes:
- **Page text & code snippets** extracted from the active tab you scan.
- **Current page URL** (used for context and local history display).
- **Visible-tab screenshots** only when you trigger a Vision Scan.
- **Optional licensing metadata** when connecting to a backend with `LICENSING_ENABLED=true`:
  - A randomly generated non-PII installation ID (`X-Client-Id`).
  - A SHA-256 digest of your license key (raw keys are never stored on the server).
  - Daily per-feature usage counters (`YYYY-MM-DD`, UTC).
  - Email address & Razorpay order/payment IDs when purchasing a Pro license via Razorpay.

## 2. How Data Is Used

- Extracted text/images are sent solely to your configured backend URL (default `http://127.0.0.1:8000`) and then to the AI provider configured on that backend (Groq, Google Gemini, or local Ollama) to generate answers.
- Scan history is stored locally in SQLite (`server/scan_history.db`, capped at 100 entries) and can be deleted via **Clear History**.
- Browser Assistant **does not sell user data**, does not run third-party ad trackers, and does not transmit data without user action.

## 3. Third-Party Services

Depending on your backend configuration:
- **Groq** / **Google Gemini** (cloud AI inference; subject to their respective privacy policies).
- **Ollama** (local inference; stays on your device/host).
- **Razorpay** (payment processing for optional Pro licenses; card/UPI details are entered solely on Razorpay Checkout and never touch Browser Assistant servers).

## 4. Storage & Retention

- Extension settings (`assistantBackendUrl`, `assistantLicenseKey`, `assistantClientId`, preferences) reside in `chrome.storage.local`.
- Server licensing records reside in `billing.db` (`HISTORY_DB_PATH` sibling by default) containing hashed license keys, masked prefixes, plan expiry, and UTC daily usage counts.
- Deleting the extension removes local browser storage. Contact your backend operator to revoke a license or delete billing email records.

## 5. Security & Contact

- Configure `SERVER_API_TOKEN` / `LICENSING_ENABLED=true` and HTTPS on any hosted backend.
- Report security issues privately as described in [SECURITY.md](../SECURITY.md).
