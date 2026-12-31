# Chrome Web Store Submission & Monetization Guide (v3.7.0)

## 1. Ready-to-Upload Package
- Build/download `browser-assistant-extension-v3.7.0.zip` (includes Manifest V3 `icons`: `16x16`, `48x48`, `128x128` PNGs).
- Upload it at the [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole) ($5 one-time developer registration).

## 2. Hosted Backend Setup (Razorpay + Freemium Limits)
Never enforce payments only in client-side JS. Deploy `browser-assistant-backend-v3.7.0.zip` to an HTTPS host (Render, Railway, Fly.io, or VPS) with these environment variables:

```env
LICENSING_ENABLED=true
FREE_DAILY_TEXT_LIMIT=10
PRO_DAILY_LIMIT=500
PRO_MONTHLY_AMOUNT_PAISE=19900
PRO_YEARLY_AMOUNT_PAISE=149900
PRO_PLAN_DAYS=30
RAZORPAY_KEY_ID=rzp_live_...
RAZORPAY_KEY_SECRET=...
RAZORPAY_WEBHOOK_SECRET=...
BILLING_ADMIN_TOKEN=<strong-random-token>
BILLING_CHECKOUT_URL=https://api.yourdomain.com/billing/checkout
SERVER_ALLOWED_EXTENSION_IDS=<your-32-char-cws-extension-id>
GROQ_API_KEY=...
```

Leave `SERVER_API_TOKEN` empty on a **public multi-user SaaS backend** (access is enforced per-user via `LICENSING_ENABLED=true`, `X-Client-Id`, `X-License-Key`, and daily quotas). Configure your Razorpay webhook pointing to:
- `https://api.yourdomain.com/billing/webhook` (events: `payment.captured`, `order.paid`, `payment.refunded`, `refund.processed`, `subscription.cancelled`, `subscription.halted`).

**Admin license tools** (protected by `BILLING_ADMIN_TOKEN`):
- `POST /billing/admin/issue` — issue a complimentary/manual Pro key.
- `POST /billing/admin/revoke` — revoke a key by `key_prefix`, `license_key`, `razorpay_payment_id`, or `razorpay_order_id`.

## 3. Chrome Web Store Listing & Privacy Disclosures
- **Single Purpose**: Analyze multiple-choice questions and coding exercises on the active webpage using a user-configured AI backend, with optional automation and local scan history.
- **Privacy Policy URL**: Publish [PRIVACY_POLICY.md](PRIVACY_POLICY.md) on GitHub Pages or your website and paste the public HTTPS URL.
- **Permission Justifications**:
  - `activeTab` / `tabs`: Capture the visible tab on explicit Vision Scan and focus target tabs for separate-panel / IDE workflows.
  - `scripting`: Inject read/write editor bridges on supported coding practice editors after user action.
  - `storage`: Persist backend URL, license key, random client ID, display layout preferences, and optional Agentic origins locally.
  - `clipboardWrite`: Copy generated code snippets when the user clicks Copy.
  - `alarms`: Manage bounded local timer checks (no background tracking).
  - `system.display`: Read-only display bounds/workArea so Presentation Workspace can position its window on a chosen monitor.
  - `<all_urls>` host permission: Extract question text/code and render the floating panel on whichever practice site the user opens, plus connect to the configured HTTPS backend.
- **Reviewer Test Notes**: Explain clearly how to configure a backend URL (hosted URL or local `http://127.0.0.1:8000` with `server/main.py`) and note that the Free plan includes 10 daily Text Scans while Vision, Coding, Journal, and Agentic V3 require a Pro license key purchased via Razorpay Checkout (`/billing/checkout`). Provide a test license key for reviewers if `LICENSING_ENABLED=true` on your production backend.

## 4. Store Graphics Checklist (Prepare Before Submitting)
- Store icon: `extension/icons/icon-128.png` (`128×128`, already included).
- At least 1 screenshot: `1280×800` or `640×400` PNG/JPEG.
- Optional small promo tile: `440×280` PNG/JPEG.
