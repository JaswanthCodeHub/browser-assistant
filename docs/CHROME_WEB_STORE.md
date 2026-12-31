# Chrome Web Store Submission Guide (v3.8.0)

## 1. Ready-to-Upload Package
- Build/download `browser-assistant-extension-v3.8.0.zip` (includes Manifest V3 `icons`: `16x16`, `48x48`, `128x128` PNGs).
- Upload it at the [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole) ($5 one-time developer registration).

## 2. Backend Setup
Users can run `browser-assistant-backend-v3.8.0.zip` locally on `http://127.0.0.1:8000`, or connect to a hosted HTTPS backend configured with `SERVER_API_TOKEN` and `SERVER_ALLOWED_EXTENSION_IDS`.

## 3. Chrome Web Store Listing & Privacy Disclosures
- **Single Purpose**: Analyze multiple-choice questions and coding exercises on the active webpage using a user-configured AI backend, with optional automation and local scan history.
- **Privacy Policy URL**: Publish [PRIVACY_POLICY.md](PRIVACY_POLICY.md) on GitHub Pages or your website and paste the public HTTPS URL.
- **Permission Justifications**:
  - `activeTab` / `tabs`: Capture the visible tab on explicit Vision Scan and focus target tabs for separate-panel / IDE workflows.
  - `scripting`: Inject read/write editor bridges on supported coding practice editors after user action.
  - `storage`: Persist backend URL, API password, display layout preferences, and optional Agentic origins locally.
  - `clipboardWrite`: Copy generated code snippets when the user clicks Copy.
  - `alarms`: Manage bounded local timer checks (no background tracking).
  - `system.display`: Read-only display bounds/workArea so Presentation Workspace can position its window on a chosen monitor.
  - `<all_urls>` host permission: Extract question text/code and render the floating panel on whichever practice site the user opens, plus connect to the configured backend.
- **Reviewer Test Notes**: Explain clearly how to connect the extension to a local backend (`http://127.0.0.1:8000` running `server/main.py`) or a hosted HTTPS backend URL.

## 4. Store Graphics Checklist (Prepare Before Submitting)
- Store icon: `extension/icons/icon-128.png` (`128×128`, already included).
- At least 1 screenshot: `1280×800` or `640×400` PNG/JPEG.
- Optional small promo tile: `440×280` PNG/JPEG.
