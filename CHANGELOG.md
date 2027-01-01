# 3.8.6

- **Final Deep Bug-Sweep & Resilience Hardening**:
  - **Ask Endpoint Parsing & Bounds (`server/study_tools.py`)**: Replaced `find("{")` / `rfind("}")` in `_parse_object()` with `json.JSONDecoder().raw_decode()` (preferring objects with `"answer"`) so trailing prose containing braces never triggers HTTP `422`; guarded `cache_ttl_fn` / `RESPONSE_CACHE_TTL_SECONDS` and `cache_max_entries_fn` against malformed or non-finite (`NaN`/`inf`) values; and added per-event-loop bounded concurrency on `/ask` (returning HTTP `429 server_busy` when saturated, matching `/solve` and `/solve-vision`).
  - **Environment Parsing & Vision Key Safety (`server/main.py`)**: Added `_safe_env_int()` and `_safe_env_float()` (rejecting malformed, `NaN`, and `inf` values with lower/upper clamps) for `OLLAMA_*`, `GROQ_*`, `*_CONCURRENCY`, `CONCURRENCY_WAIT_SECONDS`, `RESPONSE_CACHE_*`, and `VISION_MAX_TOKENS`; guarded `_cache_enabled()` and `acquire_bounded_slot()` against non-finite runtime overrides; and ensured `complete_vision()` skips in-flight keys after cooldown sleep (waiting on active events instead of overlapping on the same API key).
  - **Extension Visual Capture & Panel Safety (`extension/src/question-visuals.ts`, `extension/src/detached-panel.ts`)**: Guarded null `response.body`, malformed illustration `src` URLs (`new URL(...)`), and null 2D canvas contexts during illustration capture; added a `CSS.escape()` fallback when restoring focus in the detached panel.
  - **Regression Coverage**: Added `server/test_v386_regressions.py` and `extension/v386-regressions.test.cts`.

# 3.8.5

- **Scan (Text) & Scan (Vision) Remaining Edge-Case Fixes**:
  - **General Scan Verification Accuracy (`server/main.py`)**: Tracked `mcq_verified` explicitly inside `_solve_vision()` so general overview scans (`general_scan=True` + `allow_overview=True`) that skip `cross_check_visual_answers()` accurately report `answer_verified: false` and `answer_agreement: false` instead of falsely marking unverified MCQ output as verified.
  - **Gemini-Only Vision Support (`server/main.py`)**: Stopped `/solve-vision` from returning HTTP `503 Groq client not configured` when `GEMINI_API_KEY` is configured without `GROQ_API_KEY`; added Gemini OCR language detection for coding screenshots without an explicit language header.
  - **Robust OCR JSON Extraction (`server/main.py`)**: Replaced the greedy `re.search(r"\{.*\}", ocr_result, re.DOTALL)` with `_parse_ocr_json_object()` using `json.loads` and `json.JSONDecoder().raw_decode()` so trailing prose containing braces never breaks language detection.
  - **Transparent Gemini Self-Review Metadata (`server/main.py`)**: Added `"code_review_independent": false` when `/solve` or `/solve-vision` falls back to same-model Gemini code review, while keeping `"answer_verified": false` on unconfirmed Gemini text MCQ backups.
  - **Regression Coverage**: Added `server/test_v385_regressions.py`.

# 3.8.4

- **Full-Repository Deep Audit, Security & Reliability Hardening**:
  - **Backend Security, Validation & Resilience**: Guarded `RATE_LIMIT_MAX_REQUESTS` / `RATE_LIMIT_WINDOW_SECONDS` against malformed, negative, or non-finite (`NaN`/`inf`) values in `server/local_security.py`; skipped synchronous `get_physical_bind_ip()` network probing on import when no Groq API keys are configured in `server/main.py`; extracted prose-wrapped JSON objects and initialized `cleaned_raw` safely on non-string responses in `server/journal.py` and `server/agentic_planner.py`; guarded `NaN`/`Infinity` latency and timeout values in `server/kev_client.py`, `server/omnimind_client.py`, and `server/agentic_mcp.py`; bounded `tool_name` length stored in `McpAuditStore.record()`; returned HTTP `202` (instead of `404 -32601`) for unknown JSON-RPC notifications (`id: null`) on `POST /mcp`; wrapped legacy `POST /mcp/call` and `POST /mcp/rpc` responses in `_safe_mcp_payload()`; redacted raw upstream Turso HTTP/schema/query error bodies from client-facing OAuth `503` responses (logging sanitized details server-side); skipped inserting stateless signed `ba_c1_` DCR clients into `mcp_oauth_clients` (preventing exhaustion of `MCP_MAX_REGISTERED_CLIENTS`); enforced `16 KiB` body limits and `application/x-www-form-urlencoded` content-type checks on OAuth endpoints; and cleared stale `metadata["pending_recovery"]` on `CANCELLED` / `FAILED` transitions in `server/agentic_orchestrator.py`.
  - **Extension Hardening & DOM/Window Safety**: Fixed `extension/src/agentic-extractor.ts` index misalignment where `stripSelectors` removed `<script>`/`<style>`/overlay nodes from `clone` before matching `getComputedStyle` against `doc.body.querySelectorAll('*')`; rejected URL credentials in `navigate` and `checkbox`/`radio`/`file` targets in `fill` inside `extension/src/agentic-executor.ts`; aligned `popup.ts` private-host backend URL validation with `background.ts` (integer/octal/short IPv4, IPv4-mapped IPv6, NAT64, ULA/link-local/multicast); cleaned up orphaned windows in `openDetachedPanel()` on storage/update errors, ignored minimized bounds in `rememberDetachedPanelForUpdate()` and `presentation-workspace.ts`, sanitized restored bounds, and ignored concurrent-close errors in `panel:return`; guarded `setSelectionRange()` on non-text inputs and `event.target instanceof Element` in `detached-panel.ts`; guarded `matchesQuestion()` / `ongoingJournalStartLink()` URL parsing and validated `pageRange()` invariants in `coding-batch.ts` and `journal-automation.ts`; guarded `CSS.escape()` fallback in `automation-policy.ts`; wrapped coding-batch `sessionStorage` / `new URL` calls, added `.catch` handlers on storage writes, guarded `response.data?.answer`, and ignored extension-owned DOM mutations in `content.ts`'s `backendObserver`.
  - **Notebooks & Tests**: Added `"keep_alive": -1` and end-to-end public auth + `/api/chat` smoke testing to `notebooks/browser-assistant-kaggle-ollama.ipynb`; closed the tunnel log file handle cleanly in `notebooks/browser-assistant-colab-ollama.ipynb`; and added regression suites in `server/test_v384_regressions.py` and `extension/v384-regressions.test.cts`.

# 3.8.3

- **Deep Scan (Text & Vision) Re-Audit & Second-Pass Fixes**:
  - **Extension Scan (Text), Scan (Vision), and Ask**: Fixed `showCodingLanguageChoice(..., 'vision')` passing `'code'` as `requestedLanguage` instead of `practiceType`; stopped `visionScan()` from silently falling back to `/solve` with a guessed `'cpp'` language on `coding_language_required` / `coding_context_invalid` 422s; aligned `allow_overview` and `web` review checks in `visionScan()` with `codingQuestion`; restricted `buildGeneralScanText()` `[USER QUESTION]` prefixing in `scanPage()` to general scans so leftover Ask text cannot corrupt MCQ/ordering/checkbox/code prompts; forwarded `requestedLanguage` through `/solve` and the `/solve` → `visionScan()` handoff when there is no DOM editor; paused cleanly in single-question mode (`Shift+4` / `Shift+3`) when a code question lacks independent agreement; hid `journalCountdownBadge` and assistant overlays during `pinAskScreen()` and `askQuestion()` captures (guarded for isolated test contexts); extended minimal-mode answer badges to `A–Z`; and removed a dead ternary in `readSummaryPageText()`.
  - **Backend Scan, Export, and Gemini Backup**: Extracted a shared `build_vision_messages()` helper inside `_solve_vision()` so the Gemini multimodal backup (when Groq fails/429s during OCR or >3-image evidence collection) preserves the full prompt (`starter_code`, stack/pseudocode guidance, sentence rearrangement, writing constraints, `web`/`multiple_files`, chart comparison, embedded option labels, `coding_context`, `allow_overview`, `image_positions`, and `general_scan`); aligned Gemini vision backup `code_reviewed` behavior with Groq vision for non-`web` coding scans even when `verify_answer=False` and `review_before_submit=False`; and fixed `_extract_js_exports()` to inspect the **last** `module.exports` assignment (including later non-object overwrites).
  - **Background, Editor Bridge, Panel, History & Cleanup**: Aligned `orderingDrag` sender origin verification with `mcqSnippets` (exact origin + top-frame tab URL fallback); skipped automatic retries on `AbortError`, redirect errors, and `POST/DELETE /history` while keeping transient-offline retries for `/solve`; scoped `pasteWholeCodeIntoEditor()` to the active remembered backend question on IDE pages while keeping fresh single-file non-backend scans usable; rejected ambiguous bare filenames across folders before suffix matching in `editor-bridge.ts` `matchUri` and switched post-click Monaco lookup to `queryAllDeep()`; serialized `pwBoundsSaveTimer` writes in `presentation-workspace.ts`; kept displayed automation runs when `/automation-history` fails on refresh; removed unused `agenticOriginsSection` / `.pw-field-grid`; and added missing optional fields to `extension/src/assistant.d.ts`.
  - **Regression & Browser Test Updates**: Added `server/test_v383_regressions.py` and `extension/v383-regressions.test.cts`, and updated stale synthetic fixtures in `scripts/test_topin_browser.cjs` (mock CM6/Monaco APIs) and `scripts/test_pseudocode_browser.cjs` (review-wait loop exit).

# 3.8.2

- **Full-Repository Bug & Security Fix Release** (extension, backend, agentic/MCP/OAuth/OmniMind, packaging, Docker, CI, notebooks, and `dev_agent`):
  - **Security & Privacy**: Replaced plaintext `domDigest` values with a fixed-length 128-bit digest excluding sensitive fields (fixing both plaintext password/card leakage and `expected_dom_digest` >500-char truncation failures); blocked `grant_id`/`approval_grants`/`planning_token` in MCP transport payloads; required `mcp:task` scope (or static bearer) on `GET /mcp/audit`; enforced registered client scopes and `refresh_token` grant checks in OAuth `/oauth/authorize` and token rotation; checked client ownership before OAuth replay revocation; enforced backend origin allowlist on `/approve`, `/step`, `/recover`, and `/resume`; blocked `./me/` private note bypass in OmniMind; hardened `validate_cloud_endpoint`, `sanitize_origin_url`, `validate_oauth_redirect_uri`, `_normalize_turso_http_url`, and `kev_client` HTTPS checks; added `GEMINI_API_KEY*` and `KEV_API_KEY` (plus `AIza...` pattern) to secret redaction; rate-limited `/ask` and made prompt-injection boundary tag escaping case-insensitive; added intermediate magnitude bounds in `_safe_eval_arithmetic_expr`.
  - **Backend & AI Accuracy**: Fixed `/solve-vision` accepting `review_before_submit` and reporting `code_reviewed` accurately (matching coding automation); prevented Gemini `/solve` backup from bypassing strict verification/agreement/checkbox/writing/sentence checks or caching unverified results; mirrored checkbox verification, code review, and OCR/evidence fallback in `/solve-vision` Gemini backup; fixed `writing_constraints()` false positives on MCQs mentioning writing tasks, `free_response_question` reading-blank formats, `normalize_checked_answer()` prose corruption (`e.g.`/`x:`), `cross_check_multiple_choice()` semicolon splitting, `collect_image_evidence()` `UNREADABLE` substring false positives, `study_tools._parse_object()` `<think>` literals, `journal.py` `<think>`/uppercase JSON/HTTP status preservation, `gemini_client.py` `MAX_TOKENS`/key-hash cooldowns/400 fast-fail/`Retry-After`/`models/` prefix, `try_groq` status-code regex boundaries and bind-recovery validation, `clean_json()` schema preference, `has_usable_results()` bound MCQ refusals, Node/Express static validators, tree-sitter string/comment masking, `code_contract` C++ brace closing & JS comment stripping, `coding_context` path validation, and `agentic_verifier` unknown advisory verdicts.
  - **Extension, Detached Panel & Editors**: Fixed coding automation `/solve-vision` sending `verify_answer: !webProject`; fixed detached panel copy buttons, IDE guide controls, and `#assistant-ask-share-screen` checkbox sync; fixed `popup.ts` `computeArrangementLayout()` arguments, backend private-host validation, and Presentation Workspace Stop visibility/resize/focus behavior; capped/filtered `askQuestion()` history turns to avoid HTTP 422 lock-outs; prevented cross-question contamination in `lastGeneratedCode` / `backendSolutionsByKey`; fixed listener leaks and `handleContextInvalidated()` teardown ordering; added `.cm-editor` and `contenteditable` support and EOL normalization in `editor-bridge.ts`; fixed `matchUri` multi-file collisions, `onlineIdeStatus` line-wrap regex, `doNotModifyBeforeDash`, `$`-pattern restoration, separate unnamed `<form>` groups, `domainSuffix` HTTPS enforcement, `topin.tech` workspace regex, `parseLanguage` aliases, `coding-batch` division guard, `coding-context` version resolution/iframe body/re-injection sequence, `question-visuals` `vision_batching` cache check, `answer-requests` fallback & `AIza` redaction, and `agentic-monitor` races/unmount guards.
  - **Tooling, Notebooks, Docker, CI & `dev_agent`**: Fixed Ollama `"keep_alive": -1` integer in Colab notebook, `cloudflared` download fallback, `api.trycloudflare.com` regex, Kaggle `/tmp/ollama-models` disk check and proxy validation, `server/requirements.txt` direct `httpx==0.28.1`, Dockerfile `PORT` healthcheck and `/data` volume in `docker-compose.yml`, `scripts/package_release.py` (`notebooks/`, `.github/`, relative path check, UTF-8/LF `.sha256`, expanded secret checks), `scripts/check_repo.py` (`tools/dev_agent/`, icons, notebooks), `scripts/smoke_backend.py`, `scripts/start_journal_assistant.ps1`, `scripts/verify_mcp_runtime.*`, `.github/workflows/ci.yml` & `release.yml` (per-version release body), and `tools/dev_agent/coordinator.py` (`session/set_mode` handshake, bounded `read1(4096)` stdout reader, `-32000` classification).
- Added regression coverage in `server/test_v382_regressions.py` and `extension/v382-regressions.test.cts`.

# 3.8.1

- Add [notebooks/browser-assistant-colab-ollama.ipynb](notebooks/browser-assistant-colab-ollama.ipynb), a Google Colab and Kaggle compatible Ollama notebook that exposes Browser Assistant's authenticated native `/api/chat` HTTPS endpoint without requiring an ngrok account or preconfigured secrets (auto-generates a 32+ character Bearer token or reads `ASSISTANT_API_TOKEN` from Colab/Kaggle Secrets, and tunnels via Cloudflare Quick Tunnel with `localhost.run` and Pinggy fallbacks).
- Auto-selects `qwen2.5-coder:14b` on single-GPU 16–24 GB runtimes (Colab free `T4`, Colab `L4`, Kaggle single `T4`/`P100`) and `qwen3-coder:30b` when total free VRAM is at least 26,000 MiB (Kaggle `T4 x2`, Colab `A100`), with disk checks (avoiding Kaggle's `/kaggle/working` output limit), streaming pull progress, local + public auth self-tests, and an end-to-end public `/api/chat` smoke test.

# 3.8.0

- Completely remove the **Plan & Limits** card and Razorpay licensing/quota suite added in `v3.7.0` (`server/licensing.py`, `server/test_licensing.py`, `extension/billing-plan.test.cts`, popup Plan & Limits UI, billing headers, `LICENSING_ENABLED` / `RAZORPAY_*` env flags, and `/billing/*` routes), restoring the extension popup and backend routes to the clean `v3.6.0` baseline.
- Keep Chrome Web Store readiness assets (`extension/icons/icon-{16,48,128}.png`, `manifest.json` `icons`, [docs/PRIVACY_POLICY.md](docs/PRIVACY_POLICY.md), and [docs/CHROME_WEB_STORE.md](docs/CHROME_WEB_STORE.md)).

# 3.7.0

- Add **Razorpay Licensing, Freemium Quotas & Chrome Web Store Readiness** (`server/licensing.py`, `server/main.py`, `server/local_security.py`, `server/.env.example`, `extension/manifest.json`, `extension/icons/icon-{16,48,128}.png`, `extension/popup.html`, `extension/src/popup.ts`, `extension/src/background.ts`, `extension/src/answer-requests.ts`, `extension/styles.css`, `docs/PRIVACY_POLICY.md`, `docs/CHROME_WEB_STORE.md`):
  - **Optional Server-Side Freemium Gating (`LICENSING_ENABLED=false` by default)**: Free tier grants `FREE_DAILY_TEXT_LIMIT` (default `10`/UTC day) across `/solve` (text) and `/ask`; Pro tier unlocks Vision Scan (`/solve-vision`), Coding Solutions (`/solve` coding), Reflective Journal (`/journal`), and Agentic V3 (`/agent/*`) up to `PRO_DAILY_LIMIT` (default `500`/day). Returns HTTP `402 upgrade_required` for Pro-only features and HTTP `429 quota_exceeded` when daily caps are exhausted, releasing reserved slots on unexpected `5xx` errors.
  - **Real Razorpay Orders, HMAC Verification & Webhooks**: SQLite-backed `billing.db` storing only SHA-256 license key digests (never raw keys). Adds `GET /billing/checkout` (official Razorpay Checkout web tab), `POST /billing/order`, `POST /billing/verify` (constant-time HMAC-SHA256 signature validation + replay protection), `POST /billing/webhook` (`X-Razorpay-Signature` verification + refund/cancel auto-revocation), `GET /billing/status`, `POST /billing/activate`, and `BILLING_ADMIN_TOKEN`-protected `/billing/admin/issue` & `/billing/admin/revoke`.
  - **Popup Plan & Limits UI**: Shows live Free/Pro badge, daily usage counter, license key activation/removal, and Razorpay upgrade button opening `/billing/checkout`. Propagates `X-Client-Id` and `X-License-Key` headers from the service worker and prevents retrying `402 upgrade_required` / `429 quota_exceeded`.
  - **Chrome Web Store Readiness**: Adds `16×16`, `48×48`, and `128×128` PNG icons in `extension/manifest.json` (`icons` and `action.default_icon`), plus [docs/PRIVACY_POLICY.md](docs/PRIVACY_POLICY.md) and [docs/CHROME_WEB_STORE.md](docs/CHROME_WEB_STORE.md).
- Add automated tests in `server/test_licensing.py`.

# 3.6.0

- Completely remove the **Privacy & Collaborative** feature suite introduced across `v3.2.0`–`v3.5.0` (Privacy Mode, Share-Safe Mode, Private Workspace window, Collaborative Mode, Recording Privacy Mode, and Privacy Settings), restoring the extension popup, floating panel, detached panel, history page, service worker, styles, and backend security middleware to the clean `v3.1.13` baseline.
  - Removed files: `extension/src/privacy-core.ts`, `extension/src/private-workspace-core.ts`, `extension/src/private-workspace.ts`, `extension/private-workspace.html`, `docs/PRIVATE_WORKSPACE.md`, `extension/privacy-mode.test.cts`, `extension/private-workspace.test.cts`, `extension/collaborative-mode.test.cts`, `extension/recording-privacy-mode.test.cts`, `scripts/test_privacy_browser.cjs`, `scripts/test_private_workspace_browser.cjs`, `scripts/test_collaborative_browser.cjs`, `scripts/test_recording_privacy_browser.cjs`, and `server/test_privacy_redaction.py`.
  - Kept the accurate `SERVER_API_TOKEN` and `SERVER_ALLOWED_EXTENSION_IDS` documentation note in [README.md](README.md).

# 3.5.0

- Add dedicated **Recording Privacy Mode** for demonstrations, tutorials, and screen recordings (`extension/src/privacy-core.ts`, `extension/src/assistant.d.ts`, `extension/src/background.ts`, `extension/src/content.ts`, `extension/src/detached-panel.ts`, `extension/popup.html`, `extension/src/popup.ts`, `extension/private-workspace.html`, `extension/src/private-workspace.ts`, `extension/styles.css`, `server/local_security.py`, `server/main.py`):
  - **Dedicated Recording Controls**: Real `Start Recording Privacy Mode`, `Stop Recording Privacy Mode`, `Restore Assistant` (with explicit inline confirmation step), `Clear Temporary Data`, and toggleable `View Recording Mode Status` panel displaying recording state, detection source (`MANUAL` / `BROWSER SHARE` / `PRESENTATION`), AI/automation status, closed window count, pause reason, and synced backend health.
  - **Full Shutdown & Auxiliary Window Cleanup**: Pauses all AI processing, cancels active requests without retries, stops tab automation/journals/Agentic monitors, closes the floating sidebar and detached panel, closes extension-owned auxiliary windows/tabs (`private-workspace.html` and `history.html` when `closeAuxiliaryWindowsOnRecording` is enabled), and clears both extension-local and tab-local temporary caches while preserving preferences and Private Notes.
  - **Safe Stop & Verified Restore Workflow**: Stopping recording marks `recordingSessionActive: false` (`REC·S` badge) and stays locked until explicit confirmation (`recording:restore` with `confirmed: true` and `authorized: true`). Restoring probes backend `/health`, records `lastBackendHealthCheck`, restores the floating assistant trigger (`restoreUi: true`), and never auto-restarts cancelled tasks.
  - **Backend Sync & Honest Limits**: Rejects `X-Assistant-Mode: recording` with HTTP `423` (`recording_privacy_mode_active`) and advertises `recording_privacy_mode_supported: true` on `/health`. Explicitly notes that external recorders (OBS, Windows Snipping Tool / Game Bar, Camtasia, Loom) require manual activation with no recording-API manipulation.
- Update [README.md](README.md) auth/redaction notes to match actual `SERVER_API_TOKEN`, `SERVER_ALLOWED_EXTENSION_IDS`, and screenshot masking behavior.
- Add automated unit, backend, and Edge/Chromium E2E tests (`extension/recording-privacy-mode.test.cts`, `scripts/test_recording_privacy_browser.cjs`, `server/test_privacy_redaction.py`).

# 3.4.0

- Upgrade Share-Safe Mode with independent **Collaborative Mode (AI Active During Screen Sharing)** (`extension/src/privacy-core.ts`, `extension/src/assistant.d.ts`, `extension/src/background.ts`, `extension/src/content.ts`, `extension/src/agentic-bootstrap.ts`, `extension/src/agentic-monitor.ts`, `extension/src/journal-automation.ts`, `extension/src/detached-panel.ts`, `extension/popup.html`, `extension/src/popup.ts`, `extension/private-workspace.html`, `extension/src/private-workspace.ts`, `extension/styles.css`, `server/local_security.py`, `server/main.py`):
  - **Three-Mode Independent State Machine**: Separate `NORMAL`, `PRIVACY` (`PRIVACY_ACTIVATED -> ... -> WAITING_FOR_USER_AUTH`), and `COLLABORATIVE_ACTIVE` so Collaborative Mode never inherits Privacy Mode shutdown, temp-data wipe, or sidebar closing. Explicit user consent (`consentAccepted: true`) is required before activation; transient browser media sessions are cleared honestly across restarts while preserving `COLLABORATIVE_ACTIVE`.
  - **Backend & Extension Pause-Gate Separation**: Keep AI requests (`/solve`, `/solve-vision`, `/ask`, `/journal`), `/health`, and user-approved browser automation working during Collaborative Mode while preserving credential/PII redaction and Private Workspace leak blocking. Add optional `X-Assistant-Mode` enforcement in `server/local_security.py` (`privacy` returns HTTP `423`, `collaborative`/`normal`/omitted pass through) and report supported modes on `/health`.
  - **Multi-Session Sharing Lifecycle & Visible Disclosure**: Track multiple concurrent `getDisplayMedia` / Presentation Workspace sessions without pausing AI on session start/stop; render a visible non-blocking `#assistant-collaborative-disclosure` banner on shared webpages (no stealth or capture-exclusion claims).
  - **Live Status Panel & Real Controls**: Add the `BROWSER ASSISTANT` 6-row status panel (`Collaborative Mode`, `AI Processing`, `Backend Connection`, `Screen Sharing`, `Automation`, `Privacy Protection`) in popup and Private Workspace with real controls (`Pause/Resume AI Processing`, `Stop/Enable Automation`, `Add/Stop Browser Share`, `End Collaborative Session`, `Open Privacy Settings`) and a capped, redacted activity log.
- Add automated unit, backend, and Edge/Chromium E2E tests (`extension/collaborative-mode.test.cts`, `scripts/test_collaborative_browser.cjs`, `server/test_privacy_redaction.py`).

# 3.3.0

- Implement dedicated **Private Workspace + Share-Safe Architecture** (`extension/src/private-workspace-core.ts`, `extension/private-workspace.html`, `extension/src/private-workspace.ts`, `extension/src/background.ts`, `extension/popup.html`, `extension/src/popup.ts`, `extension/styles.css`, `docs/PRIVATE_WORKSPACE.md`):
  - **Separate Private Workspace Window**: Dedicated extension application window (`private-workspace.html`) hosting Private Notes (`assistantPrivateNotes`), backend API URL/password configuration, Agentic V3 credentials, preferred coding language, Privacy/Share-Safe controls, and interrupted-task recovery — tracked in `TRUSTED_CONTEXTS`-only `chrome.storage.session` and placed on the non-presentation display when multiple extended displays are available (with explicit disclosure that OS/browser screen-capture exclusion is not claimed).
  - **Strict Isolation Boundaries**: Block all `privateWorkspace:*` and `privacy:updateSettings` messages from webpage content scripts (`403`) while allowing extension-origin pages (including popup windows that have `sender.tab`); scan outbound AI requests (`containsPrivateDataLeak`) to block accidental leakage of configured API tokens or Private Workspace notes (`>= 24` chars); preserve Private Notes and settings across temporary sensitive-data cleanups.
  - **Non-Duplicate Requests & Safe Interrupted-Task Recovery**: Add in-memory concurrent AI request deduplication (`409 duplicate_request_prevented`) and a metadata-only `assistantInterruptedTasks` ledger (no prompts, screenshots, keys, emails, phones, or notes) with idempotent one-click **Recover tab** (blocks duplicate recovery, never auto-restarts cancelled tasks) and **Dismiss** controls.
- Add automated unit and browser tests (`extension/private-workspace.test.cts`, `scripts/test_private_workspace_browser.cjs`).

# 3.2.0

- Implement production-grade **Privacy Mode** and **Share-Safe Mode** across the extension and backend (`extension/src/privacy-core.ts`, `extension/src/background.ts`, `extension/src/content.ts`, `extension/src/agentic-bootstrap.ts`, `extension/src/agentic-monitor.ts`, `extension/src/journal-automation.ts`, `extension/src/presentation-workspace.ts`, `extension/src/detached-panel.ts`, `extension/src/history.ts`, `extension/src/popup.ts`, `extension/popup.html`, `extension/history.html`, `extension/detached-panel.html`, `extension/styles.css`, `extension/manifest.json`, `server/local_security.py`):
  - **Authoritative Privacy State Machine**: Serialized transitions (`NORMAL` -> `PRIVACY_ACTIVATED` -> `STOPPING_AI` -> `CANCELLING_AUTOMATION` -> `CLEARING_DATA` -> `WAITING_FOR_USER_AUTH` -> `RESTORING_NORMAL` -> `NORMAL`) with monotonic `revision` tracking, fail-closed browser restart recovery, and explicit user-authorization gating so previously queued/cancelled tasks never auto-restart.
  - **Real Cancellation & Hard Service-Worker Gates**: Track every in-flight AI/Agentic request with `AbortController` and abort immediately on pause (blocking transient retries); stop screenshot captures (including mid-capture races), automation, coding editor bridges, Agentic V3 monitors, journal automation, detached panel polling, and background health/update timers while paused.
  - **Share-Safe Mode & Supported Lifecycle Integration**: Dedicated Share-Safe toggle, configurable in-page keyboard shortcut (default `Alt+Shift+P` with live chord recorder), customizable MV3 command `privacy-share-safe-toggle` (at `chrome://extensions/shortcuts` without exceeding Chrome's 4-`suggested_key` cap), opt-in Presentation Workspace auto-pause (`autoPauseOnPresentationStart`), and explicit `getDisplayMedia` browser share session tracking (`track.onended` locks state awaiting user restore). Honestly discloses that MV3 extensions cannot universally detect external desktop sharing/recording apps (Teams, Zoom, Meet, OBS, OS recorders).
  - **Sensitive Data Protection & User-Controlled Cleanup**: Redact API keys/tokens/PEM keys/JWTs, password assignments, emails, phone numbers, and secret URL query parameters before AI transmission; mask visible password/email/tel/cc/`[data-private]` regions in captured screenshots; clear temporary sensitive caches (`assistantAskMemory`, `assistantLastGeneratedCode`, `assistantBackendSolutionsByKey`, `assistantRememberedBackendQuestions`, and tab `sessionStorage` resume keys) while preserving user preferences (`assistantBackendUrl`, tokens, origins, settings). Extend `server/local_security.py` with broader token patterns and `redact_pii()`.
  - **Polished Accessible UI**: Top-level Privacy & Share-Safe control card in the toolbar popup, collapsible Privacy Settings drawer, in-page Privacy-Locked panel, detached-panel locked state, history deletion banner, light/dark high-contrast theming, and `prefers-reduced-motion` support.
- Add automated unit and browser tests (`extension/privacy-mode.test.cts`, `scripts/test_privacy_browser.cjs`, `server/test_privacy_redaction.py`).

# 3.1.13

- Fix `HTTP 422: An independent solve could not confirm a valid displayed option.` on MCQs whose displayed option texts carry shuffled embedded labels (for example, row `B` showing `Option A: ...` while row `A` shows `Option C: ...`) (`server/vision_images.py`, `server/main.py`):
  - Resolve embedded `Option X:` labels unambiguously in `bind_displayed_choice` (accepting outer row letter + full text, outer row letter + stripped body, exact verbatim embedded option text, or unique stripped body), while still rejecting conflicting letter/body pairings, swapped duplicate bodies, and ambiguous bare letters.
  - Add `embedded_choice_label_guidance()` to `/solve`, `/solve-vision`, and independent verifier prompts whenever shuffled embedded `Option X:` prefixes are present so models include the outer row letter and verbatim text.
- Add regression tests in `server/test_vision_recovery.py`.

# 3.1.12

- Fix recurring `Vision Error: HTTP 422` (`The initial visual solve did not provide every answer.`) on `/solve-vision` (`server/vision_images.py`, `server/main.py`):
  - Strip harmless wrappers (`Answer:` / `Correct answer:` prefixes, outer quotes, and markdown bold around option labels) in `bind_displayed_choice` while still strictly rejecting conflicting option letter vs text.
  - Add strict verbatim format guidance for single-choice vision prompts (`"answer":"Option X: exact option text"`).
  - Retry once with a clean strict-schema visual solve when `cross_check_visual_answers` rejects the initial solve solely for an unbindable/incomplete answer format, still requiring independent cross-check agreement before returning any answer.
  - Allow configured Google Gemini multimodal backup to run (with full cross-check verification) on format-only `VisionUnconfirmedError` failures while continuing to skip Gemini on genuine disagreements, unreadable images, ambiguity, and missing context.
- Add regression tests in `server/test_vision_recovery.py`.

# 3.1.11

- Harden the **Agentic V3 (Closed Shadow)** toggle shortcut (`extension/src/agentic-monitor.ts`, `extension/src/background.ts`, `extension/manifest.json`, `extension/popup.html`):
  - Listen on `window` in capture phase (with `document` fallback) and allow non-text `<input>` targets (`radio`/`checkbox`/`button`/`submit`/`reset`/`image`/`file`) so page scripts or radio selections cannot swallow `Alt + Q`.
  - Add an optional Chrome command `agentic-toggle` (without `suggested_key`, keeping Chrome's 4-`suggested_key` cap intact) wired to `{action: 'agent:toggle'}` (verifying `sender.id === chrome.runtime.id`) so users can bind any global shortcut in `chrome://extensions/shortcuts` that works even inside iframes and code editors.
  - Extend unit test coverage in `extension/phase2-agentic.test.cts`.

# 3.1.10

- Change the **Agentic V3 (Closed Shadow)** Hide/Show keyboard shortcut from **`Alt + G`** to **`Alt + Q`** (`⌥Q`) (`extension/src/agentic-monitor.ts`, `extension/popup.html`, `extension/phase2-agentic.test.cts`) to avoid colliding with Chrome's built-in **Ask Gemini** (`Alt + G`) shortcut.

# 3.1.9

- Add **`Alt + G`** (`⌥G`) keyboard shortcut to toggle **Agentic V3 (Closed Shadow)** Hide/Show (`extension/src/agentic-monitor.ts`, `extension/popup.html`, `extension/src/assistant.d.ts`):
  - Ignores untrusted, repeat, composing, and typing events (`INPUT`/`TEXTAREA`/`SELECT`/`contentEditable`), registers `aria-keyshortcuts="Alt+G"`, and removes the listener cleanly on `unmount()`.
  - Prevent buttons (such as `Authorize origin`) from wrapping onto two lines inside the Agentic V3 box and list `Toggle Agentic V3` (`⌥G`) under **Keyboard shortcuts** in the toolbar popup.
  - Add unit test coverage in `extension/phase2-agentic.test.cts`.

# 3.1.8

- Fix **QA Control** version mismatch hint and polish layout (`extension/src/content.ts`, `extension/styles.css`):
  - Compare `backendVersion` and `extensionVersion` numerically so a newer backend tells the user to **reload the extension in `chrome://extensions`** instead of asking them to restart/downgrade the backend.
  - Stop duplicating `automation.error` inside `#assistant-automation-status` since `#assistant-automation-latest` already displays the error box right below.
  - Lay out `Start automation` / `Pause` / `Stop` in a single equal-height grid row (`1.45fr 1fr 1fr`, `white-space: nowrap`) so buttons never wrap awkwardly onto two lines.

# 3.1.7

- Fix invisible white-on-white `<select>` dropdown options (including **QA Control → Coding language**, Journal selects, and popup selects) in dark mode on Windows Chrome (`extension/styles.css`, `extension/src/content.ts`):
  - Explicitly apply `color-scheme` and solid light/dark `background-color` + `color` rules on `select option` and `optgroup` for both light and `data-tone="dark"` surfaces while keeping closed selects transparent.

# 3.1.6

- Fix toolbar popup **Authorized websites** horizontal overflow and polish popup UI layout (`extension/src/popup.ts`, `extension/styles.css`):
  - Stack each authorized website entry cleanly as a two-row card (`agentic-origin-top` with origin URL + status badge, and right-aligned `agentic-origin-actions` buttons below) so `Verify` / `Revoke` buttons never overflow past card or popup borders.
  - Widen the popup from `290px` to `340px`, add card border containment (`overflow: hidden; min-width: 0;`), align checkbox labels cleanly, and apply consistent monochrome button/input styling matching the rest of the extension.

# 3.1.5

- Propagate explicit, backend-verified Agentic V3 website authorizations into **QA Control** (`extension/src/automation-policy.ts`, `extension/src/content.ts`, `extension/src/assistant.d.ts`) via strict one-way sync:
  - Added `setAuthorizedOrigins`, `getAuthorizedOrigins`, and `isUserAuthorizedOrigin` to `BrowserAssistantAutomationPolicy`, normalizing only plain `http(s)` origins without credentials.
  - Subscribed `content.ts` to `chrome.storage.local` (`assistantAgenticOrigins`) with abort cleanup so clicking **Authorize origin** / **Verify** / **Revoke** in Agentic V3 or the popup updates **QA Control** live (`authorized:<origin> (Authorized ✓)` or `<target-id> (Authorized ✓)`).
  - Preserved the existing `website:<origin>` fallback for non-Agentic users and kept the security direction strictly one-way (Agentic V3 never inherits permission from `automation-policy.ts`).
  - Added unit test coverage in `extension/coding-automation.test.cts`.

# 3.1.4

- Add backend-persisted, principal-isolated Agentic V3 authorized website verification (`authorized_origins` table in `agent_memory.db`):
  - Add `authorize_origin`, `revoke_authorized_origin`, `is_origin_authorized`, `list_authorized_origins`, and `count_authorized_origins` in `server/agentic_memory.py`; revoking an origin also clears active `browser_sessions` for that origin.
  - Add `GET /agent/origins`, `POST /agent/origins`, and `POST /agent/origins/revoke` (requiring `trusted_user_gesture: true` and valid plain `http(s)` origins) plus `authorized_origins_count` / `origin_allowlist_required` on `GET /agent/status` (`server/agentic_orchestrator.py`).
  - Fail closed by default (`AGENTIC_REQUIRE_BACKEND_ORIGIN_ALLOWLIST=true`) with `403 origin_not_authorized` on `POST /agent/plan`, `POST /agent/tasks`, and `POST /agent/sessions/heartbeat` until the website is explicitly authorized on the backend; documented in `server/.env.example`.
  - Keep `extension/src/automation-policy.ts` isolated while updating `extension/src/background.ts` to bind tab origin requests strictly to the tab's own origin, filter cross-origin `GET /agent/origins` responses from tabs, and allow the trusted toolbar popup to list, verify, and revoke authorized origins.
  - Update `extension/src/agentic-monitor.ts` to verify with the backend before granting local origin state, show `Authorized (Verified ✓)` vs `Local only (unverified)` with a `Verify` button, react to popup revocations via `chrome.storage.onChanged`, and add an **Authorized websites** section to `extension/popup.html`, `extension/src/popup.ts`, and `extension/styles.css`.
  - Add regression tests in `extension/phase2-agentic.test.cts`, `extension/phase2-security.test.cts`, and `server/test_phase2_agentic.py`, and update existing Agentic backend tests to authorize their fixture origins explicitly.

# 3.1.3

- Add authenticated remote Ollama support (`OLLAMA_HOST` + `OLLAMA_API_KEY`) for connecting the Kaggle GPU + ngrok notebook (`qwen3-coder:30b` / `qwen2.5-coder:14b`):
  - Pass `host`, `Authorization: Bearer <OLLAMA_API_KEY>`, `ngrok-skip-browser-warning: true` (for ngrok domains), and explicit `stream=False` to `ollama.Client` (`server/main.py`).
  - Require HTTPS when `OLLAMA_API_KEY` is used with non-loopback hosts, redact `OLLAMA_API_KEY` in `server/local_security.py` and error messages, surface a clear `OLLAMA_MODEL` mismatch hint, and expose safe `ollama_remote` / `ollama_auth_configured` flags on `/health`.
  - Document remote Ollama variables in `server/.env.example`, show `Ollama ✓` in the toolbar popup when `ollama_fallback_enabled` is true (`extension/src/popup.ts`), and add unit tests in `server/test_maintenance.py`.

# 3.1.2

- Show backend `version` and `Gemini` configuration status in the toolbar popup (`extension/src/popup.ts`), e.g. `online · v3.1.2 (Groq ✓ · Gemini ✓)`, while keeping backward compatibility with minimal `/health` mocks.
- Stack popup **Backend connection** and **Agentic V3** labels/inputs full-width (`extension/styles.css`) so labels never wrap beside the URL input on narrow popups.

# 3.1.1

- Fix `Vision Error: HTTP 422` (`no confirmed answer from the supplied evidence`) on `/solve-vision` (`server/main.py`):
  - Recover strict valid JSON from `choice.message.reasoning` / `choice.message.reasoning_content` when Groq reasoning models (such as `qwen/qwen3.8-27b`) return an empty `choice.message.content`, while ignoring non-JSON reasoning prose.
  - Fall back to `TEXT_MODELS` (`GROQ_TEXT_MODEL`) on `general_scan` (`allow_overview=True`, `verify_answer=False`) when vision returns an empty non-refusal result and readable page text (`>= 20` chars) is supplied, and preserve fallback failure details on coding scans.
  - Allow configured Google Gemini multimodal backup to run when Groq vision returns an empty non-refusal result (skipping genuine `VisionUnconfirmedError` disagreements, explicit `{"readable":false}` verdicts, and strict-agreement MCQs), and cross-check Gemini MCQ answers when `verify_answer=True`.
  - Log safe diagnostic flags (`raw_len`, `raw_blank`, `explicit_unreadable`, `general_scan`, `is_code_scan`) on empty vision responses.
- Add regression tests in `server/test_vision_recovery.py`.

# 3.1.0

- Sync extension and backend capabilities from `bharathwajverse/browser-assistant` (`v3.1.9`, commit `c0da416`) while keeping repository metadata, CI/release workflows, `tools/dev_agent`, `SECURITY.md`, `.gitignore`, `docker-compose.yml`, and OmniMind read-only safeguards intact:
  - **Multi-question Backend IDE memory & switcher**: Remember up to 10 distinct questions even on the same SPA URL (`assistantBackendSolutionsByKey`, `assistantRememberedBackendQuestions`, `assistantLastGeneratedCode`), switch between saved/solved solutions with `Q1`/`Q2`/`Q3` labels, show explicit folder/file guides with `Copy command: create folders & write all files`, and preserve read-only `.ace_editor` markdown codeblocks (`extension/src/content.ts`, `extension/src/coding-automation.ts`).
  - **Smart per-file Paste routing**: Route QA Control per-file **Paste** buttons (`pasteWholeCodeIntoEditor`) through the multi-frame/Sandpack/CCBP IDE `pasteEditorCode` handler first with `codingEditor` and clipboard fallback (`extension/src/content.ts`).
  - **Inline comments & backend generation hardening**: Require concise inline comments (without `TODO`/`FIXME`/`TBD` placeholders) and visible/hidden test-case verification in single-file and multi-file prompts; start multi-file Backend Development (`backend_project=True`) Groq calls at `max(8192, GROQ_COMPLETION_TOKEN_LIMIT)` with `low` reasoning effort; check `bcrypt`/`sqlite`, Mongoose `11000`/`CastError`, and password-hash safety (`server/main.py`).
  - **Ask screen memory & study tools**: Add `/ask` endpoint with multi-turn memory, optional screen-share context (`Remember screen` / compressed screenshot caching), response caching, and bounded provider budgets (`server/study_tools.py`, `extension/src/content.ts`).
  - **Optional Gemini backup & Kev router**: Add optional Google Gemini backup (`server/gemini_client.py`) and optional local Kev-0.8B MCQ router (`server/kev_client.py`) with 3rd-model tie-breaking, Groq `401`/`402`/`400 json_validate_failed`/`400 output_parse_failed` resilience, and per-request attempt/token accounting.
  - **Topin Tech, Sidus/Aurora & C++ DSA support**: Add C++ ADS Modules 1–10 syllabus guidance (`CPP_DSA_SYLLABUS_GUIDANCE`), Topin IDE/coding detection, and Sidus/Aurora Reflective Essay/Journal handling (`server/journal.py`, `extension/src/coding-automation.ts`, `extension/src/automation-policy.ts`).
  - **CCBP MathJax/matrix/NumPy solvers & private scan history**: Add local exact matrix/NumPy index solvers, KaTeX/Unicode normalization, timed Skip unlock recovery, private `history.html` scan/automation log page (`extension/history.html`, `extension/history.css`, `extension/src/history.ts`), and Windows-safe `scripts/test_extension.cjs` test runner.
  - **Security & hosted guard**: Require `SERVER_API_TOKEN` before enabling extra `SERVER_ALLOWED_HOSTS` (`server/local_security.py`) and read page `questionImage` assets inside the content script instead of the privileged background worker (`extension/src/question-visuals.ts`).
- Add regression coverage across `extension/*.test.cts`, `server/test_*.py`, and `scripts/test_*.cjs`.

# 3.0.24

- Harden Node.js single-file (`Express`/`SQLite`/`Transform` streams) and cross-file CommonJS validation (`server/main.py`):
  - Fix `code_language_mismatch` false positives on ES6/Node classes (such as `class WordReplacer extends Transform`) by replacing bare `\bclass\s+\w+` in Java detection with strong Java signatures, expanding JavaScript signatures (`require(`, `module.exports`, destructured `const { ... } =`), and preventing ties from overriding the requested language.
  - Extend `_validate_node_backend_files` with `_validate_js_cross_file_exports` (catching destructured/object/default `require()` <-> `module.exports` mismatches), `_check_route_shadowing` (preventing `/:param` routes placed before static sibling routes like `/stats`), Mongoose 7+/8+ deprecated `useNewUrlParser`/`useUnifiedTopology` guards, and rejecting `require('body-parser')` when absent from `package.json`.
  - Add `_validate_node_single_file` inside `validate_code_results` to reject missing `app.use(express.json())` when reading `req.body`, unguarded `app.listen()` / `process.exit()` when exporting `module.exports = app`, global `app.use(authenticateToken)`, `db.run('SELECT ...')`, plain-text `password ===` on `/login`, missing `path.join(__dirname, ...)` on SQLite `open()`, and route shadowing.
- Add unit tests in `server/test_coding_context.py`.

# 3.0.23

- Harden Node.js/Express/Mongoose MVC backend generation and add deterministic post-generation validation (`server/main.py`, `server/coding_context.py`):
  - Add `_validate_node_backend_files` inside `validate_code_results` to reject and automatically repair common MVC test-runner failures before returning code: omitted `server.js`/`app.js` exports when required, unguarded `.listen()` or `process.exit()` calls at module top level alongside `module.exports`, double router mount prefixes (`app.use('/books', ...)` + `router.get('/books/...')`), mismatched `routes/*.js` `:param` vs controller `req.params.*` names, Mongoose controllers missing HTTP `400` (`ValidationError` / duplicate key `11000`) or `{ new: true, runValidators: true }` on updates, and bare `findById*` calls ignoring schema domain IDs (`bookId`, `gameId`, `movieId`) or throwing `CastError` 500 instead of returning `404`.
  - Refine `_multiple_files_prompt`, `build_system_prompt`, `build_code_review_prompt`, and `context_instructions` so `server.js`/`app.js` is only omitted when explicitly marked unmodified, `MONGODB_URL` uses safe localhost fallback without overriding test DB URIs with hardcoded `dbName` unless required, and `err.keyPattern || {}` is safely guarded.
- Add regression unit tests in `server/test_coding_context.py`.

# 3.0.22

- Add deterministic **Terminal Commands — Setup & Run** synthesis (`server/coding_context.py`, `server/main.py`) and UI rendering (`extension/src/content.ts`, `extension/src/detached-panel.ts`, `extension/styles.css`):
  - Generate idempotent setup commands (`mkdir -p ... && touch ...`) for target project files not yet present in `project_files`/`workspace_files`, plus `npm install`, `node <entry>` (`index.js` / `server.js` / `app.js`), and `ccbp submit NJS...` when applicable, accompanied by a concise step-by-step `setup_note` telling the user what to create/run before pasting.
  - Render a dedicated **Terminal Commands — Setup & Run** card with a one-click `Copy` button (both in the floating panel and popped-out `detached-panel`), and show an inline file-creation command + `Copy cmd` hint directly under any file card whose `Paste` action reports `File missing`.
- Add unit and Chromium browser regression coverage in `server/test_coding_context.py` and `scripts/test_coding_context_browser.cjs`.

# 3.0.21

- Fix direct coding editor discovery, Sandpack folder pasting, Vision rate-limit/cropped recovery, and tough backend Node.js/Express/SQLite/MongoDB generation:
  - Stop excluding solution editors nested inside page-level `#codingQuestionInfoContainer` or `[class*="CodingQuestion" i]` wrappers (`extension/src/coding-context.ts`, `extension/src/content.ts`), traverse open Shadow DOM (`queryAllDeep`) and cross-origin iframes (`inspectAny` in `extension/src/background.ts`), prefer rich editors over custom testcase textareas, expand Monaco (`getModels()`, React fibers, `.native-edit-context`), CodeMirror 6 (`cmTile`, React fibers), and Ace fallbacks, and automatically expand collapsed folders in Sandpack `.sp-file-explorer` before pasting nested paths (`extension/src/editor-bridge.ts`).
  - Strengthen Node.js single-file and multi-file system/review prompts (`server/main.py`) for SQLite clause ordering (`WHERE ... GROUP BY ... HAVING ... ORDER BY ... LIMIT ? OFFSET ?`), whitespace-boundary buffering in `Transform` streams (`lastIndexOf` before regex replacement instead of raw-length slicing), `mongodb-memory-server` / numeric domain IDs, MongoDB aggregation pipelines (`$match`/`$unwind`/`$lookup`/`$group`/`$project`), `$elemMatch`, projected `.populate()`, pagination, rate-limit `429`, TTL caching, and cookie sessions.
  - Improve `Scan (Vision)` resilience (`server/main.py`, `extension/src/answer-requests.ts`): remove duplicate `build_system_prompt` bloat inside `repair_messages`, parse compound `Retry-After` durations (`vision_retry_after`) and classify 429 rate limits cleanly (`vision_failure_detail`), bypass viewport-cropping loops (`_is_screenshot_viewport_issue`) with `repair_generator` text-model fallback, and avoid double-period formatting on provider error messages.
- Add regression tests in `extension/coding-context.test.cts`, `extension/answer-requests.test.cts`, `extension/external-ide-routing.test.cts`, `scripts/test_coding_context_browser.cjs`, `scripts/test_vision_recovery_browser.cjs`, `server/test_coding_context.py`, and `server/test_vision_recovery.py`.

# 3.0.20

- Fix `Scan (Vision)` coding review failures (`HTTP 422: The code could not be confirmed against the screenshot`) on LeetCode and split-pane coding sites:
  - Add `[data-track-load="description_content"]` and `#qd-content` to coding description/prose/snippet selectors (`extension/src/coding-context.ts`), keep rich editors from colliding with unrelated `<textarea>` inputs (such as custom testcases), limit generic `button`/`span` language detection to the editor's own container instead of page-wide elements, and add single-model `monaco.editor.getModels()` fallback in `browserAssistantInspectEditor` (`extension/src/editor-bridge.ts`).
  - Make `Scan (Vision)` code review resilient (`server/main.py`): normalize verdict casing in `parse_code_review`, retry once without `response_format` if the vision reviewer returns malformed JSON, avoid contradicting complete `coding_context.problem_text` with screenshot-only failure wording, fall back to `try_independent_code_review` against extracted context when the screenshot itself is scrolled/cropped, and include the underlying review failure detail in `VisionUnconfirmedError`.
- Add regression tests in `extension/coding-context.test.cts` and `server/test_coding_context.py`.

# 3.0.19

- Restore the one-click `Paste` button (`extension/src/content.ts`, `extension/src/background.ts`, `extension/src/editor-bridge.ts`, `extension/styles.css`) next to `Copy` on every scanned code card so clicking `Paste` inserts the code directly into the active CCBP IDE (`learning.ccbp.in` Ace/Monaco, same-origin `/ide/...` iframe, or matching `Open IDE` `ide.ccbp.in` tab), Sandpack CodeMirror 6 workspace, CCBP HTML/CSS/JS web project editor, CodeMirror 5, or focused code editor without running or submitting automatically.
- Add regression tests in `extension/coding-context.test.cts`, `extension/external-ide-routing.test.cts`, `extension/maintenance.test.cts`, `scripts/test_coding_context_browser.cjs`, and `scripts/test_external_ide_browser.cjs`, and update `docs/CODING_ASSISTANCE.md`.

# 3.0.18

- Fix live QA failures discovered by running all 31/31 CCBP Backend exercises locally:
  - Avoid false-positive `TODO` placeholder rejections in `validate_code_completeness` on SQL queries/table names like `FROM todo` / `CREATE TABLE todo` (`NJSCPRHNKY`), while still rejecting actual `TODO:` / `// TODO` / `# todo:` comments and `FIXME`/`TBD`/code fences.
  - Omit duplicate `problem_text` inside `context_instructions` when `content.text` already carries the full problem text (`server/coding_context.py`, `server/main.py`), cutting token size so long problems (`NJSCPFGDL2`) fit comfortably within model TPM limits.
  - Automatically strip synthetic `app/` directory prefixes in `normalize_project_files_response` when CCBP Node MVC files map to root workspace files and `project_files` has no `app/` prefix.
  - Treat `.env` / config / Markdown / `.txt` / `.http` files in multi-file outputs as non-code config/text inside `_project_file_language` rather than parsing `MONGODB_URL=mongodb+srv://...` as JavaScript (`NJSCPKWK3Q`).
  - Strengthen Node.js prompts for `bcrypt.hash`/`bcrypt.compare` in SQLite auth, relative sub-router paths (`/protected` under `/users`), and `roles.flat()` in RBAC middleware; match `"Write a script ... UTF-8 encoding"` as `full_program` in `extension/src/coding-context.ts`.
- Add regression tests in `extension/coding-context.test.cts` and `server/test_coding_context.py`.

# 3.0.17

- Preserve offscreen `SOURCE COMPLETENESS` in `Scan (Vision)` primary and reviewer prompts (`server/main.py`) when complete extracted `coding_context.problem_text` accompanies a tall multi-file coding screenshot (and raise multi-file Vision token budget to `6144`), preventing false rejection when long CCBP Backend or Topin split-pane problems span multiple scroll viewports.
- Clean up per-file multi-file card rendering (`extension/src/content.ts`): show `approach`/complexity once on the first file card instead of repeating on every file card, and format `TypeScript`/`HTML`/`CSS` labels cleanly alongside JavaScript.
- Add `test_vision_multi_file_nodejs_preserves_source_completeness_and_files_schema` in `server/test_coding_context.py`.

# 3.0.16

- Complete coverage across all 31 CCBP Backend Development coding exercises and 10 modules' Reading Materials inside `server/main.py` prompts (`build_system_prompt`, `_multiple_files_prompt`): note Mongoose `5.x` vs `7.x` connection options (`useNewUrlParser`/`useUnifiedTopology` per `package.json`), direct `authenticateToken` exports, `$or` `_id`/custom-ID fallback queries, `fs.stat` (`isDirectory()`/`isFile()`), word-boundary `\bWord\b` regex stream counts, SQLite `SELECT DISTINCT` joins + `|| 0` null aggregate defaults, date padding (`dd/MM/yyyy` vs unpadded), and `index.js` entry files even when `package.json` `"main"` states `app.js` or `server.js`.
- Update regression assertions (`server/test_coding_context.py`) and `docs/CODING_ASSISTANCE.md`.

# 3.0.15

- Include `.html`, `.css`, and `.txt` workspace files in same-origin Monaco `Open IDE` file discovery (`extension/src/editor-bridge.ts`) and match plain `<div>ccbp submit NJS...</div>` containers in `extension/src/coding-context.ts`.
- Refine Backend Development single-file and multi-file prompts (`server/main.py`, `server/coding_context.py`) from verified `Open IDE` workspaces (`Employee Management`, `Gadgets Page`, `Todo Application`, `Authentication`, `Append Text to File`, `Check File Access Permission`, `Read, Transform, and Write Data`) and Reading Materials: map `app/` diagram trees to workspace-root paths when appropriate, align `MONGODB_URL` / `dbName` / `require.main === module` guards, distinguish custom-ID vs `_id` Mongoose lookups and `?filter=field:value&sort=...` queries, and distinguish standalone `index.js` `fs`/stream scripts (no `module.exports`) from Express `app.js` modules.
- Update regression tests (`extension/coding-context.test.cts`, `server/test_coding_context.py`) and `docs/CODING_ASSISTANCE.md`.

# 3.0.14

- Support same-origin IDE `<iframe>` inspection (`extension/src/coding-context.ts`, `extension/src/editor-bridge.ts`) so embedded Monaco editors (such as CCBP `Open IDE` `/ide/...`) and Explorer file metadata (`activeFile`, `projectFiles`) are read cleanly without touching cross-origin frames.
- Refine Backend Development prompt instructions (`server/main.py`) using verified CCBP `Open IDE` and Reading Material conventions (`bcrypt` + `sqlite` `{ open }` vs `bcryptjs` + `mongoose`, `findByIdAndUpdate(..., { new: true })`, numeric/regex filters, `stream.Transform` `_transform`/`_flush` + `pipeline`, and matching workspace `module.exports` patterns).
- Add same-origin IDE iframe and Reading Material prompt regression tests in `extension/coding-context.test.cts` and `server/test_coding_context.py`.

# 3.0.13

- Support CCBP Backend Development `Open IDE` coding pages (`#codingQuestionInfoContainer`, `ccbp submit NJS...`) in read-only Text/Vision scans (`extension/src/coding-context.ts`): preserve `[data-testid="markdown-codeblock"]` `.ace_editor` snippets without requiring `textarea[readonly]`, infer Node.js across Express/SQLite/`fs`/Streams/Mongoose MVC prompts, and recognize `controllers/` and `middlewares/` paths for multi-file answers.
- Update Node.js single-file and multi-file system prompts (`server/main.py`) with Backend Development conventions (CommonJS `module.exports = app`/router/model/middleware, snake_case-to-camelCase SQLite mapping, exact route trailing slashes, status codes, `fs`/stream `Transform` `console.log` strings, and omitting pre-provided scaffold files) and add Backend metadata aliases in `server/journal_syllabus.json`.
- Add regression tests in `extension/coding-context.test.cts` and `server/test_coding_context.py`, and document Sandpack/Backend project support in `docs/CODING_ASSISTANCE.md`.

# 3.0.12

- Handle `.tsx` React syntax and spread attributes (`{...props}`) cleanly in multi-file project validation (`server/main.py`) via the `tsx` tree-sitter parser, skip stdout sample matching on `multiple_files` API/component tasks, infer the primary JS/TS code language when an `.html`/`.css` tab is active inside a Sandpack workspace (`extension/src/editor-bridge.ts`, `extension/src/coding-context.ts`), and inspect `value.sandpack.files` on Sandpack context providers.
- Add regression tests in `extension/coding-context.test.cts` and `server/test_coding_context.py`.

# 3.0.11

- Support Sandpack and split-pane coding workspaces in read-only Text and Vision scans (`extension/src/coding-context.ts`, `extension/src/editor-bridge.ts`): preserve read-only Ace example blocks inside problem descriptions (stripping line-number gutters), locate split-pane description panels without `<main>`/`<article>` landmarks, read CodeMirror 6 `cmView` editors without requiring global `window.EditorView`, and extract Sandpack file lists, active tabs, and static read-only views.
- Add generic multi-file coding context and backend validation for non-`web` languages (`server/coding_context.py`, `server/main.py`): accept `active_file`, `project_files`, and `workspace_files`, guide Node.js/Express/SQLite/Mongoose/stream projects without assuming stdin scaffolds, validate named-file `files` responses per file extension, allow legitimate JS/TS spread/rest syntax while still rejecting stub ellipses, and preserve `files` schemas across retries and independent reviews.
- Add regression tests across `extension/coding-context.test.cts`, `server/test_coding_context.py`, and `scripts/test_coding_context_browser.cjs`.

# 3.0.10

- Correct Groq HTTP error classification: rate-limit token counts such as `4030` no longer trigger a global permission cooldown. Keep genuine access denials protected and allow alternate permitted models after explicit model restrictions.
- Add regression tests using SDK responses for rate limits and access denials. No provider credentials or security settings changed.

# 3.0.9

- Bind Text and Vision coding scans to one validated, fresh editor/problem context; preserve selected language versions, SQL dialects, starter interfaces, and provider fallback requirements.
- Add read-only Monaco, Ace, CodeMirror 5/6 (when its public API is exposed), textarea, contenteditable and marked starter-code adapters. Prefer focused or uniquely actionable editors; request a language explicitly when evidence is missing/conflicting.
- Reject mismatched language metadata, supplied interface changes, incomplete editor reads, stale code/problem/language contexts and response IDs. Offer one-scan language overrides and copy individual named files.
- Keep existing security controls and configuration; add no permissions, credentials, dependencies or automatic insertion/submission behavior.

# 3.0.8

- Send empty Text Scan requests directly to the existing Vision fallback, bound the handoff to the original question, and surface validation, verification and privacy errors in the panel.

# 3.0.7

- Add opt-in Multi-Display **Presentation Workspace** (`extension/src/presentation-workspace.ts`) using supported Chrome MV3 APIs (read-only `system.display` geometry and `chrome.windows`) to detect physical displays, primary/secondary roles, extended layouts, bounds/workArea, Windows DPI scaling, and orientation (`0°`/`90°`/`180°`/`270°`), with safe automatic single-display window/tab sharing fallback when only one display or mirrored displays are active.
- Reconcile dedicated workspace window placement via `openDetachedPanel` (`extension/src/detached-panel-background.ts`, `extension/src/background.ts`) with strict `workArea`-clamped integer geometry (`computeClampedWindowBounds`), monitor disconnect/resolution/DPI-change recovery (`onDisplayChanged`), duplicate-window serialization mutex, bounded resize retries, and stale-state reconciliation across restarts.
- Add monochrome responsive **Presentation Workspace** controls in `popup.html` / `popup.ts` and `detached-panel.html` / `detached-panel.ts` (enable/disable toggle, Detect Displays button, visual arrangement preview, Presentation/Workspace display selectors, Start/Stop/Restore Default Layout buttons, adjustable Light/Dark/Auto themes, adjustable panel width/height, keyboard accessibility, and native screen-sharing instructions for Microsoft Teams, Google Meet, Zoom, OBS Studio, and Windows Screen Recording without intercepting or concealing OS capture).
- Enforce extension-sender checks (`sender.id === chrome.runtime.id`) and corrupted-settings sanitization (`sanitizeSettings`), keeping Presentation Workspace disabled by default while preserving all `v3.0.6` OAuth signed DCR, MCP, QA Control, syllabus, journal, and development-worker safeguards.

# 3.0.6

- Persist OAuth 2.1 Dynamic Client Registration across ephemeral Render deployments, restarts, and idle spin-downs using stateless HMAC-SHA256 signed `ba_c1_...` client IDs (`MCP_OAUTH_CLIENT_SIGNING_KEY` or domain-separated derivation from `MCP_OAUTH_ADMIN_PASSWORD`) with deterministic key-bound confidential secrets (`ba_sec_...`), strict signature/redirect-origin/scope re-validation, and fail-closed rejection of unknown, tampered, or revoked clients (`server/agentic_oauth.py`).
- Add disabled-by-default optional Turso/libSQL HTTP `/v2/pipeline` OAuth storage (`MCP_OAUTH_TURSO_URL`, `MCP_OAUTH_TURSO_AUTH_TOKEN`) with `validate_cloud_endpoint()` + `resolve_safe_endpoint_ips()` SSRF validation, `follow_redirects=False`, fail-closed partial-config rejection, and `configured_secrets()` redaction (`server/local_security.py`, `server/.env.example`), plus restart and Turso regression coverage (`server/test_phase7_oauth_persistence.py`).
- Add read-only verified checkpoint recovery (`load_checkpoint`, `--recover-checkpoint`) and bidirectional `antigravity_acp` <-> `codex_cli` continuity & dual-unavailability regression tests in `tools/dev_agent/coordinator.py` and `tools/dev_agent/test_coordinator.py`.

# 3.0.5

- Add isolated `antigravity_acp` (`--worker agy_acp`) execution to `tools/dev_agent/coordinator.py` using official `agy acp --stdio --gemini-dir <temp_dir> --app-data-dir ba-iso-cli --include-default-customizations=false --sandbox --disable-telemetry`, confining session config and MCP startup strictly to a disposable directory while preserving global `~/.gemini/*/mcp_config.json` and failing closed on any `session/request_permission` or tool/MCP event (`isolation_violation`).
- Add sanitized Google OAuth and quota readiness checks (`agy login --status`, `agy usage --json`) and verify bounded sequential Codex-to-Antigravity subscription continuity under Windows Job Object containment without API keys or paid credit overflow (`useG1Credits: false`).
- Resolve moderate development-only `css-what` advisories (`GHSA-4x64-245j-54h4`, `GHSA-2xp8-p559-r942`, `GHSA-9j36-46c5-8qff`) in `package-lock.json` (`8.0.0 -> 8.1.0`), leaving zero vulnerabilities reported by `npm audit`.
- Fix a race condition in `extension/src/content.ts` (`waitForReadableQuestion`) where exiting the instructor waiting modal immediately after `history.pushState` could transition `automation.state` before `revalidateAutomationAfterNavigation()` ran, causing a false `NAVIGATED` stop; add deterministic regression coverage in `extension/class-quiz-wait.test.cts`.

# 3.0.4

- Fix cross-platform Linux/POSIX Codex CLI executable test assertion in `tools/dev_agent/test_coordinator.py`, add OS file-lock duplicate-execution prevention (`_execution_guard`), and add bounded opt-in transient network retry (`--retry-transient`) without retrying quota limits or policy refusals.
- Read expected runtime version dynamically from `extension/manifest.json` in `scripts/verify_mcp_runtime.py` and `scripts/verify_mcp_runtime.cjs`.
- Supersedes unpublished tag `v3.0.3` (`676379f`), whose Linux Release CI run failed before publishing packages or assets.

# 3.0.3 (superseded tag; unpublished)

- Return the running backend version and a verified, non-identifying authentication summary in MCP health/status, with matching output schemas and route-level OAuth/static-token coverage.
- Correct authentication and deployment documentation in SECURITY.md.
- Replace loop-bound OmniMind subprocess pipes with bounded, cross-loop-safe stdio supervision and offload child reaping from the event loop (`server/omnimind_client.py`); enforce read-only database startup and reject write RPCs in the read-only bridge.
- Gate Windows development-worker launch on successful process-tree containment; add native `@openai/codex` executable discovery, read-only auth readiness inspection, and verified per-run isolated `codex_cli` execution (`--ignore-user-config --ignore-rules --ephemeral -s read-only`) with JSONL tool/MCP-violation rejection and bounded opt-in sequential continuity (`tools/dev_agent/coordinator.py`).
- Fix `scripts/verify_mcp_runtime.cjs` Chrome OAuth verification to abort non-loopback network traffic and capture the loopback `303` callback locally alongside robust `@modelcontextprotocol/sdk` version lookup.
- Include `scripts/test_keyboard_shortcuts.cjs` and `scripts/test_panel_tone.cjs` in `scripts/package_release.py`, enforce `DEFAULT_BACKEND_VERSION` validation, and run `tools/dev_agent` tests in `.github/workflows/release.yml`.
- Record validated synthetic-worker checkpoints locally; reject unreadable configuration and non-boolean MCP disable flags before any worker launch (`antigravity_cli` fails closed when global OmniMind lacks `"disabled": true`).
- Exclude the local pairing credential from Git discovery and reject token files in release inputs.
- Add a process-local compatibility adapter for the existing OmniMind v1 bridge: fsynced Windows atomic no-replace rename when hard links are unavailable, without editing installed files or the live vault.
- Add a separate opt-in local development-worker prototype with fixed synthetic fixtures, bounded process supervision, credential isolation, independent validation and fail-closed startup checks. No remote MCP tools or production execution capabilities are added.
- Publication, remote deployment, live ChatGPT/Claude web connector clicks, and laptop-off agent execution remain pending explicit approval or unsupported locally.

# 3.0.2

- Allow validated client callback origins and trusted OAuth redirect destinations alongside `'self'` in the OAuth consent `Content-Security-Policy` `form-action` header (`server/agentic_oauth.py`) so browsers follow `POST /oauth/authorize` `303` redirects back to Claude and ChatGPT instead of blocking navigation and causing duplicate submission `Authorization Expired` errors.
- Retain strict `default-src 'none'`, `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `Cache-Control: no-store`, mandatory PKCE `S256`, `600s` authorization request expiration, and single-use CSRF consumption, with added unit regression assertions for consent CSP headers and expired authorization requests.

# 3.0.1

- Add opt-in standards-compliant OAuth 2.1 + PKCE (`S256`) + Dynamic Client Registration (`RFC 7591`) + `RFC 8414` / `RFC 9728` authorization server (`MCP_OAUTH_ENABLED=false` by default) in `server/agentic_oauth.py` for remote MCP connectors while preserving static `MCP_API_TOKEN` Bearer support and independent `SERVER_API_TOKEN` / `AGENT_API_TOKEN` scoping.
- Enforce fail-closed OAuth consent with CSRF protection, timing-safe operator password verification (`MCP_OAUTH_ADMIN_PASSWORD`), trusted redirect-origin allowlisting, `client_secret_basic` / `client_secret_post` / `none` authentication, rotating refresh tokens, and atomic replay family revocation.
- Add `MCP_READ_ONLY_TOOLS_ONLY` (`false` by default) to restrict remote MCP clients to safe read-only tools (`assistant_get_health`, `assistant_get_status`, `assistant_get_capabilities`, `assistant_get_supported_actions`, `assistant_search_documentation`, `assistant_inspect_page_summary`) while keeping planning, browser mutation, restricted assessments, and private OmniMind notes inaccessible.

# 3.0.0

- Add opt-in Agentic V3.0 orchestration (`AGENTIC_V3_ENABLED=false` by default) with goal classification, capability/latency/local-privacy model routing across Groq and optional Ollama, structured plan policy validation, evidence-based postcondition verification, intelligent failure classification, bounded self-correction, adaptive replanning, and task cancellation.
- Add Streamable HTTP MCP `v2025-11-25` server (`MCP_SERVER_ENABLED=false` by default) with `15` schema-validated `assistant_*` tools, RFC 9728 protected-resource metadata discovery, session & principal ownership enforcement, single-use context-bound approval grants, and independent `SERVER_API_TOKEN` / `AGENT_API_TOKEN` / `MCP_API_TOKEN` authentication.
- Add optional read-only-by-default OmniMind MCP Brain stdio integration (`OMNIMIND_ENABLED=false`) for sanitized experience context retrieval and gated checkpoints alongside authoritative SQLite task state.
- Harden backend security boundaries: reject caller-supplied actor/privilege fields, prevent pre-auth task/browser-session state disclosure, enforce SSRF/DNS-rebinding protections in `CloudBrowserTransport` (`CLOUD_BROWSER_ENABLED=false`), validate origin/host suffix matching and trusted reverse-proxy headers, and run Docker containers as non-root `appuser` with automatic cloud `0.0.0.0:$PORT` bind resolution.
- Remove the retired ERP assignment tracking and mobile notification subsystems (`erp-*`, `mobile-*`, Web Push, VAPID, ntfy.sh, QR pairing, mobile gateway, and `erp-reminder-tick.yml`) while preserving QA Control, Text/Vision Scan, matrix/fraction/code verification, SQLite scan history, the journal prompt, and all six subject syllabi (`60` modules).

# 2.9.62

- Preserve all numeric matrices and their labels when a single MathML block contains a complete equation, instead of flattening its rows and duplicate renderer copies.
- Canonicalize raw TeX and rendered numeric matrices consistently for question identity so an equivalent re-render does not discard a pending answer. Changed values and option order still invalidate it.
- Bind independently checked TeX matrix answers to complete numeric DOM options using exact matrix values.

# 2.9.61

- Stop rejecting complete Python solutions for ellipses inside docstring formulas, comments and output strings.
- Recognize legitimate Python ellipsis indexing and variadic tuple annotations while retaining rejection of placeholder expressions and independent pre-submission code review.

# 2.9.60

- Preserve one structured fraction from KaTeX/MathML instead of concatenating numerator, denominator and duplicate renderer text.
- Bind equivalent exact rational math answers across plain/TeX fraction notation, keeping signs, denominators, option letters and units checked before returning the original displayed option.
- Keep independent Text/Vision verification and strict code-output matching; no question-specific answer is hardcoded.

# 2.9.59

- Verify numeric nested-list returns by values, order and shape for explicitly list-returning Python function starters, rather than rejecting a correct result for the judge's NumPy-style display spacing.
- Keep exact stdout checks for full programs and unsupported return formats. Preserve plain-list return types and prevent sample-format repairs from requesting printed strings or NumPy arrays.

# 2.9.58

- Revert PR #26 (merge dc9d419), restoring the pre-merge 2.9.53 application behavior as requested.
- Remove that merge's per-request provider budget and its added local launcher, watchdog, study tools and separate history-page features.
- Retain the authenticated Render connection repair and prior verified Vision recovery fixes. Provider quotas and answer verification still apply.

# 2.9.57

- Settle per-request output reservations using reported completion usage so short answers leave room for independent verification instead of consuming their entire requested maximum.
- Release unused output for known pre-generation provider rejections while retaining the bounded attempt cap and conservative reservations for unknown usage or network outcomes.
- Explain a genuine retry/output allowance exhaustion without incorrectly telling users to shorten a small question or wait for an unrelated provider quota reset.

# 2.9.56

- Restore the authenticated hosted backend connection removed during the local-feature merge, fixing HTTP 400 host rejection on Render.
- Trust Render's exact assigned hostname only with an API password configured, retain host/origin checks and restore the extension's saved server settings.
- Keep private history access restrictions and local defaults; reject invalid remote URLs instead of silently switching to a local server.

# 2.9.55

- Open saved scan history in the extension-owned history page so private history reads and deletion work under the existing authorization boundary.
- Restore a code scratchpad in the scan panel and retain its text when the panel rerenders.
- Verify the practice safety browser flow, including hidden-content exclusion, stored-markup rendering, deletion feedback, and exact code copy.
- Permit a manual CI run on forks when automatic pull-request runs do not start.

# 2.9.54

- Merge upstream 2.9.46–2.9.53 while retaining local history, practice controls, launcher, and question tools.
- Add Ask for general questions and remove the webpage Summary control; keep Text and Vision scans for page questions.
- Recognize jumbled event ordering in QA Control, including Select only and Answer & submit flows.
- Bound Groq calls per request, honor cooldowns, and surface rate-limit errors instead of silently dropping question content.
- Keep Ask compatible with the active model wrapper, send retry timing to QA Control, and bound long-page text and Vision captures to backend limits.

- Incorporate upstream single-choice Vision disagreement clarification and explicit ambiguity reporting while preserving local QA and question tools.

# 2.9.53

- Recover a single-choice Vision disagreement with one bounded clarification review and a fresh blind confirmation, both requiring explicit ambiguity checks, reasoning and exact option binding.
- Distinguish questions whose unstated conditions change the answer from generic visual disagreement; unresolved or incomplete reviews still withhold the answer.

# 2.9.52

- Regenerate incomplete/malformed non-code answers in their original question format instead of requesting implementation code.
- Retry a truncated Vision response once with a bounded larger output budget, retaining the original question and images and requiring the normal verification afterward.
- Use complete supplied question/code text alongside the screenshot, report specific confirmation failure reasons, and reject option-labeled answers for typed fields.

# 2.9.51

- Support word-limited written responses such as essays and reviews as complete typed answers.
- Check the word range and independently review required points, style and grammar instead of requiring two freely written drafts to match exactly.

# 2.9.50

- Detect numbered keyword-transformation textareas labeled "Write the answer for sentence (n)" and bind them to their corresponding source blanks.
- Verify every missing phrase and required word before filling the complete group and using its shared Submit. Apply the two-to-five-word constraint only when explicitly supplied.

# 2.9.49

- Treat slash-delimited sentence rearrangements as typed answers in Text/Vision instead of requiring option letters.
- Verify that every original fragment, including repeated words, appears exactly once and preserve fragment order internally; accept only cosmetic initial capitalization and final punctuation differences between independent solves.
- Preserve sentence prompt lines, require agreement before displaying typed answers, and explain sentence-specific uncertainty without asking for nonexistent options.

# 2.9.48

- Retain inline deletion targets and full preformatted inputs when attaching complete pseudocode editor models to automated and manual MCQ requests.
- Include those inputs in question identity, and require independent agreement for single-choice code/complexity practice before selecting an answer.
- Guide code verification using the actual implementation, height versus node-count complexity, and successor/predecessor behavior. Conflicting checkbox code solves remain unconfirmed.

# 2.9.47

- Open external Node.js IDE exercises, inspect the actual single JavaScript target file and include its complete current source in generation instead of assuming app.js or Express.
- Bind editor writes to the inspected filename and source, preserving undo for nonempty Monaco models. Pause on ambiguous files, unreadable contents or concurrent edits.
- Verify exact saved bytes and JavaScript syntax before the portal submit command; count completion only from a new matching grading report.

# 2.9.46

- Apply strict single-choice answer agreement to manual Text Scan and Vision Scan, withholding answers when agreement is unavailable.
- Preserve inline/preformatted question code during manual scans even when no editor model snapshot is present.

# 2.9.45

- Require strict option-bound agreement before classroom single-choice automation selects or submits; pause on uncertainty or an unavailable independent text model.
- Hydrate full classroom code snippets and preserve code indentation and multiline option text instead of relying on editor viewport fragments.
- Reject conflicting option letters/text in visual checks and preserve specialized chart calculations. Agreement reduces unchecked submissions but does not guarantee a perfect score.

# 2.9.44

- Ignore Python placeholder comments when comparing function signatures, preserving literal defaults and parameter checks.
- Recover missing closing braces in C++ portal starter scaffolds and exclude an appended top-level Python program from the C++ starter interface. Generated solutions still require valid syntax and the original class, access and callable types.

# 2.9.43

- Reduce initial vision image dimensions to 1600 pixels without cropping or removing context.
- On provider HTTP 413, retry with 1280 then 1024 pixel images; persistent oversized requests return actionable HTTP 413 instead of retryable 502.

# 2.9.42

- Support up to seven distinct Groq API keys, including sparse configurations.
- Automatically wait for explicit vision rate-limit cooldowns up to five minutes before retrying, with Stop/Pause and stale-question safeguards retained.

# 2.9.41

- Add an optional HTTPS hosted-backend connection in the extension popup while preserving the local default.
- Require a configured API password for every hosted Render request and test rejected, invalid, and valid password cases.

# 2.9.40

- Exclude hidden description text and Ace input/measurement/gutter elements from coding prompts.
- Preserve sample-editor row breaks and significant spaces, including a trailing space after the final star.

# 2.9.39

- Give independently rejected code up to two corrections, with exact sample strings and line widths for pattern spacing.
- Regenerate malformed correction responses once, preserving code syntax and starter-interface checks before another independent review.
- Report exhausted code verification separately from provider outages.

# 2.9.38

- Open coding questions through the row's navigation arrow, including SVG handlers, without selecting the bookmark button.

# 2.9.37

- Use Alt+J for Reflective Journal.

# 2.9.36

- Try a backup cloud model when journal generation fails and request structured JSON with a bounded reasoning budget on GPT-OSS.

# 2.9.35

- Hold text answers for review when independent verification is malformed or agrees with only part of a batch.
- Verify pseudocode questions using the complete code instead of marking pattern matches as verified answers.

# 2.9.34

- Give typed answers their own exact-value prompt and verification, preserving signs and literal pointer values.
- Retry a returned deferred question once and clear its deferred status after a confirmed submission.

# 2.9.33

- Add shared implementation-based stack checks to generation and independent text/vision verification.
- Explain when two complete checkbox checks find no option supported by the supplied question and code.

# 2.9.32

- Improve verification for ordering questions across topics and row counts by matching every step's exact text and requiring a complete agreed order.
- Verify the right-to-left next-greater-element stack sequence locally before dragging.

# 2.9.31

- Preserve coding descriptions, constraints, and sample formatting when reading the portal and during provider fallback.
- Compare predicted sample outputs during coding review and correct mismatches before returning the code.

# 2.9.30

- Apply checkbox answer-set verification to groups of linked questions and verify the selections across the entire group before submitting.

# 2.9.29

- Verify every option in checkbox questions before submitting, and check the displayed linked-list stack push and pop statements locally.

# 2.9.28

- Fix automatic ordering on CCBP practice by ignoring the temporary drag preview and moving through the correct side of the destination handle.

# 2.9.27

- Add regression coverage for the journal-ready panel path: QA Control opens only for the matching journal controller and an already-open panel is reused.

# 2.9.26

- Verify the order of linked-list stack pop steps locally and map the result to the displayed rows for automatic drag-and-drop.

# 2.9.25

- Automatically press the drag handle and retry on practice rows that become draggable only on press.

# 2.9.24

- Use the practice row as the primary drag target and retry the handle if the whole list stays unchanged.
- Show the verified order using the current row numbers when a drag does not take effect.

# 2.9.23

- Verify linked-list stack push ordering locally and map the steps to the displayed positions.
- Keep drag-and-drop working when the practice page replaces its drag controls during a move.

# 2.9.22

- In AUTO mode, Vision Scan summarizes readable assignment overviews and instructions while retaining verification for questions.
- Verify ReLU tensor-parallelism questions locally and match the answer to its displayed option.

# 2.9.21

- Replace the glass theme with a transparent, monochrome interface: no background fills, gradients, blur, shadows or coloured accents. The page stays visible through the panel, popup, journal card and separate window, and hierarchy comes from typography, spacing and 1px neutral rules.
- Make panel ink follow the page behind it: black on light backgrounds, white on dark ones, re-measured on open, scroll, resize and drag with a WCAG-based tone choice.
- Show correct answers in green, using a brighter green on dark pages.
- Replace the macOS Option chords with Control + Shift (⌃⇧O open, ⌃⇧X close, ⌃⇧S vision scan, ⌃⇧M minimal mode), and fix the bug where every chord toggled minimal mode instead of running its own action.
- Register the four panel actions as Chrome commands so they still fire when a page cancels key events, ignore a command that echoes an already-handled key, and keep the original backtick, `]`, `\` and `[` keys working.
- Add real-Chromium coverage for the chords, browser commands, backdrop tone and green answers.

# 2.9.20

- Keep CCBP classroom quiz automation waiting while the instructor start dialog is visible, then resume when the first question loads.

# 2.9.19

- Add all ten Foundation of Data Science modules to Reflective Journal, including the listed labs.

# 2.9.18

- Recognize Reflective Journals and their countdown on www.sidus.net as well as sidus.net.

# 2.9.17

- Move the Aurora Journal launcher, shortcuts, and countdown to sidus.net.
- Solve array-stack empty() step ordering locally, regardless of how the steps are shuffled.
- Verify other ordering questions using renumbered steps and preserve any complete code snippet with the question.

# 2.9.16

- Include the backend launcher module in the Docker image so the service starts and passes its health checks.

# 2.9.15

- Start supported automation from Alt+A without a confirmation popup or startup banner, including Aurora Reflective Journal.
- Keep the floating panel closed when a journal opens from the Assessments shortcut.

# 2.9.14

- Start Batch Coding with Alt+A from the CCBP Coding Problem Set without a confirmation dialog or startup banner.

# 2.9.13

- Use Alt+A to open the selected CCBP course practice and continue on the question page without a startup prompt.

# 2.9.12

- Start MCQ automation directly with Alt+A on CCBP practice and practice review pages, without a confirmation popup or startup banner.

# 2.9.11

- Reload the locally built Chrome extension as soon as the current panel is idle and a complete new build is available.
- Show the actual running build in the panel and identify older backends before starting drag-and-drop.
- Keep the backend launcher running across workspace builds and drain active requests before loading the new version.
- Read the full code on practice and review routes and check recognizable linked-list pseudocode against the displayed choices.

# 2.9.10

- Solve the six-step sorted linked-list merge exercise locally against the displayed order.
- Retry verification when ordering answers disagree and require a complete sequence with each displayed number used once.

# 2.9.9

- Detect sentence transformations when directions and passage are rendered separately or keywords are split across inline elements.
- Use the active MCQ prompt and its matching code context. Ignore stale question wrappers.
- Match Big-O options across display backticks and spacing without changing operators or option letters.

# 2.9.8

- Recognize grouped passage comprehension, person matching, and sentence gaps with a shared Submit.
- Verify two-to-five-word sentence transformations, including the unchanged given word, before filling the set.

# 2.9.7

- Continue from reading passages with multiple-choice options to passages with one text box per blank.
- Verify one word for each blank against its passage, fill every field, and check the complete set before the shared Submit.

# 2.9.6

- Recognize linked reading blanks from their numbered prompts, including layouts without named radio groups or associated labels.
- Verify every blank against its own options, check that all selections are still present, and use the shared Submit once per set.
- Wait for the next passage after submission, including when it reuses the same question and option text.

# 2.9.5

- Accept the primary answer when the independent verification solver returns unparseable responses instead of blocking automation with a 422 error.
- Accept multi-answer questions (fill-in-the-blank) when the majority of individual answers agree with the independent solve.

# 2.9.4

- Run Alt+A automation directly without opening, expanding, or moving either assistant panel; ignore the shortcut while a text or code editor has focus.
- Record direct automation runs independently from scan history in the existing local SQLite database.
- Detect linked multi-blank questions with one shared Submit action, verify each blank separately, and select every answer before submission.

# 2.9.3

- Restyle the floating panel, popup, journal controls, countdown, and practice quiz with frosted surfaces and opaque, high-contrast text.
- Add visible keyboard focus, readable disabled states, and compact layouts for narrow viewports.

# 2.9.2

- Reconnect Text Scan after the backend starts without requiring a page reload.
- Keep option letters from appearing twice in the local practice quiz scan.
- Include illustrations in answer buttons in Vision Scan.
- Keep Groq fallback keys available to each request during concurrent retries.
- Keep the backend available if the journal syllabus or prompt is missing.
- Clarify which Python environment to use to install and start the backend on Windows.

# 2.9.1

- Roll back the v2.9.0 feature set and restore the v2.8.26 implementation.

# 2.8.26

- Remove the n8n WhatsApp journal reminder, workflow template, and popup settings. Upgrading clears saved webhook credentials and reminder records.

# 2.8.25

- Start, pause and resume automation with Alt+A. Keep Alt+Shift+A as a compatible alternative and update the popup and button hints.

# 2.8.23

- Paste reviewed Node.js code into an empty `app.js` in the CCBP Online IDE. Check that the editor saved the code and that it passes JavaScript syntax checks before starting grading.

# 2.8.22

- Record the release process for every completed Browser Assistant update, including verification of the published GitHub Release.

# 2.8.21

- Preserve the rows of rendered numeric matrices and calculate RREF pivot-count answers locally.

# 2.8.20

- Track active journal countdowns separately. Opening another journal keeps earlier timers visible and keeps each reminder independent.

# 2.8.19

- Show the journal countdown in a small corner badge on other websites, even with the Assistant panel closed.

# 2.8.18

- Save the visible journal clock as soon as it appears and restore it on immediate same-tab reloads while extension storage finishes saving.

# 2.8.17

- Display approximate journal time remaining on the pinned Chrome toolbar icon across tabs.

# 2.8.16

- Explain how to reopen an existing draft when Aurora returns to Guidelines before showing the journal timer.

# 2.8.15

- Restore the saved countdown for the same journal on the Guidelines page and show the last journal countdown in QA Control elsewhere on Aurora.

# 2.8.14

- Show the last journal countdown in QA Control on Aurora's Assessments page.
- Add an optional n8n webhook reminder when the journal submission has not been confirmed near 30:00 remaining.

# 2.8.13

- Show the journal countdown after a page reload and in the Chrome extension popup when away from the journal page.

# 2.8.12

- Removed Lab Report from the extension and local backend.
- Verify the supported Row Parallelism question using the input and weight dimensions.

# 2.8.7

- Verify single-choice text answers against the original displayed options and retry once when independent solves disagree.

# 2.8.6

- Calculate supported 2×2 matrix inverse and matrix multiplication dimension questions locally when exactly one displayed choice matches.

# 2.8.5

- Continue a practice run after an answer cannot be verified. Use a verified Skip control where supported and keep deferred questions visible for review. On other pages, wait for manual advance and resume on the next question.

# 2.8.4

- Match equivalent numeric matrix notation in verified answers while preserving cell values, order, and option labels.
- Retry an incomplete text verification once. Text and Vision scans require verified answers before using them for a detected question.

# 2.8.3

- Improved chart and table answer verification. Use structured vision responses and one extra check when a response is malformed or the first two solves disagree.
- Report vision provider cooldowns so automation can wait before retrying a rate-limited request.

# 2.8.2

- Added npm distribution for the Chrome extension and local backend. GitHub release tags publish the matching package through npm Trusted Publishing.

# 2.8.1

- Git tracks the extension source and regression tests as TypeScript. The build generates the JavaScript for the Chrome install ZIP.

# 2.8.0

- Migrated all Chrome extension scripts to TypeScript and kept the existing automation behavior.
- The installable extension includes compiled JavaScript. The source archive includes TypeScript and build configuration.

# 2.7.7

- Generate and review online IDE code while the workspace opens, so the two waits overlap.

# 2.7.6 — 2026-11-03

- Extend Start automation for single-file CCBP Node.js IDE questions. Match the workspace to the question's submit command, open `app.js`, save reviewed JavaScript into an empty file after a syntax check, and submit for grading. Existing source is left for review. A new grading report is required to show completion.

# 2.7.5 — 2026-11-03

- Start automation on a CCBP Node.js assignment opens its Online IDE or focuses its existing workspace tab, then prepares a complete `app.js` from the question description. Copy the result into the IDE editor and save it.

# 2.7.4 — 2026-11-02

- Manual Vision Scan now includes complete recognized MCQ text/options and full code models. Read complete chart/option illustrations rather than only a cropped viewport, and reject stale results after question changes.
- Preserve small labels with a 2400px image limit and one backend JPEG compression; frontend chart capture uses PNG.
- Cross-check vision MCQs with a second visual solve that does not receive the proposed answers. Disagreement, incomplete checks and unreadable evidence return an explicit unconfirmed response instead of the first answer.
- Remove fabricated certainty from the vision prompt; distinguish percentage points from percentage comparisons and support multiple selections/free responses. Agreement is not a 100% accuracy guarantee and adds a model request.

# 2.7.3 — 2026-11-02

- Fix false question-change errors when SQL/code answer options repaint their editor viewport during answer generation.
- Populate option text from full editor models before requesting an answer. Preserve a separate ordered model snapshot, including duplicate source bindings, and reject actual source changes before selection.
- Verify complete option text, viewport repaint stability, real prompt/model changes and duplicate bindings; all 179 JavaScript tests pass.

# 2.7.2 — 2026-11-02

- Fix full MCQ snippet access after portal navigation without a document reload and on review routes. Chrome's original document route no longer blocks the read-only editor bridge.
- Recover a missing top-frame document URL from Chrome's tab URL; retain exact portal-origin, extension-sender and child-frame checks, complete-model extraction and partial-code rejection.

# 2.7.1 — 2026-11-02

- At the user’s request, remove the added 2.7.0 pairing, TLS, encrypted storage, privacy-mode and authorization-confirmation layer.
- Restore the tested 2.6.76 feature set, including five-image batching and existing shortcuts, with no pairing/setup requirement.
- Preserve history and settings. Baseline loopback binding, Host/Origin checks and safe rendering remain.

# Changelog

## 2.6.76 — maintenance candidate, 2 November 2026

- Preserved the five-image feature through three-image evidence batches, complete
  context synthesis, duplicate mapping, bounded retries and strict raster checks.
- Fixed provider key exhaustion, authentication fallback, malformed results,
  database connection cleanup and meaningful API status/error handling.
- Bound screenshot capture to its requesting tab/window; validated extension
  messages and added request-scoped MV3 keepalive cleanup.
- Corrected stationary badge opening, long Text Scan extraction, hidden executable
  text leakage, blocked-storage Stop and inaccurate shortcut help.
- Added local origin/Host protection and provider-secret redaction.
- Corrected Docker build context, full hashed dependency locking, complete-source
  packaging and release test coverage. Security-fixed Pillow 13 requires Python 3.11+.
- See the repair report for executed checks and remaining deployment limitations;
  this entry does not claim a published release or verified cloud credentials.

## Unreleased

- Reworked onboarding, configuration, API and architecture documentation from source.
- Added contributor checks, explicit release packaging, roadmap, and launch checklist.
- Made CI execute existing tests with failures enforced and read-only PR permissions.
- Fixed duplicate Compose environment mapping and included the practice page in Docker.
- Strengthened exclusions for credentials, history, and private local artifacts.

The original publication preparation identified itself as 2.6.6. No earlier public
release history was substantiated; these local maintenance versions do not imply
that tags or public releases have been created.
