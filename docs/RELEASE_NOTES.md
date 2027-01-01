# Browser Assistant 3.8.6

- **Final Deep Bug-Sweep & Resilience Hardening**:
  - Replaced `find("{")` / `rfind("}")` in `study_tools._parse_object()` with `json.JSONDecoder().raw_decode()` (preferring objects containing `"answer"`) so trailing prose with braces cannot break `/ask`.
  - Guarded `/ask` cache TTL and `max_entries` against malformed, `NaN`, and `inf` values, and added per-event-loop bounded concurrency (`429 server_busy` with `Retry-After: 2`) wired to `TEXT_SOLVE_CONCURRENCY` and `CONCURRENCY_WAIT_SECONDS`.
  - Added `_safe_env_int()` and `_safe_env_float()` in `server/main.py` across `OLLAMA_*`, `GROQ_*`, `*_CONCURRENCY`, `CONCURRENCY_WAIT_SECONDS`, `RESPONSE_CACHE_*`, and `VISION_MAX_TOKENS`, plus non-finite runtime guards in `_cache_enabled()` and `acquire_bounded_slot()`.
  - Fixed `complete_vision()` re-selecting an in-flight API key after cooldown sleep; it now skips in-flight keys and waits on active events instead of overlapping requests.
  - Guarded null `response.body`, malformed illustration URLs, and null 2D canvas contexts in `extension/src/question-visuals.ts`, and added a `CSS.escape()` fallback in `extension/src/detached-panel.ts`.
  - Added regression tests in `server/test_v386_regressions.py` and `extension/v386-regressions.test.cts`.

# Browser Assistant 3.8.5

- **Scan (Text) & Scan (Vision) Remaining Edge-Case Fixes**:
  - Fixed `_solve_vision()` reporting `answer_verified: true` / `answer_agreement: true` on `general_scan` + `allow_overview` responses where `cross_check_visual_answers()` was intentionally skipped (now tracked via `mcq_verified`).
  - Enabled Gemini-only `/solve-vision` (including OCR language detection for coding screenshots) when `GEMINI_API_KEY` is configured without `GROQ_API_KEY`.
  - Replaced the greedy OCR JSON regex in `_solve_vision()` with `_parse_ocr_json_object()` using `json.JSONDecoder().raw_decode()` so extra `{...}` text after the JSON object does not break language detection.
  - Marked same-model Gemini backup code reviews with `"code_review_independent": false` on `/solve` and `/solve-vision` (keeping `"answer_verified": false` for unverified `/solve` Gemini MCQ backups).
  - Added `server/test_v385_regressions.py`.

# Browser Assistant 3.8.4

- **Full-Repository Deep Audit, Security & Reliability Hardening**:
  - **Backend Security, Validation & Resilience**: Added malformed/`NaN`/`inf`/negative bounds guards for rate-limit env vars (`server/local_security.py`), `kev_client.py` `latency_ms`, `omnimind_client.py` timeout, and `agentic_mcp.py` session TTL; skipped import-time `get_physical_bind_ip()` network probing when no Groq keys are configured; hardened prose-wrapped JSON extraction and non-string handling in `journal.py` and `agentic_planner.py`; bounded `McpAuditStore` `tool_name` length; returned HTTP `202` for unknown JSON-RPC notifications (`id: null`) on `POST /mcp` and applied `_safe_mcp_payload()` to legacy `/mcp/call` and `/mcp/rpc` responses; redacted upstream Turso error bodies from OAuth `503` responses (logging sanitized details server-side); stopped storing stateless signed `ba_c1_` DCR clients in `mcp_oauth_clients`; enforced `16 KiB` body caps and form content-type validation on OAuth endpoints; and cleared stale `pending_recovery` metadata on `CANCELLED`/`FAILED` transitions.
  - **Extension Hardening & Window/DOM Safety**: Fixed `agentic-extractor.ts` live/clone DOM index misalignment when stripping `<script>`/`<style>`/overlay nodes before computed-style visibility checks; blocked credentialed `navigate` URLs and `checkbox`/`radio`/`file` `fill` targets in `agentic-executor.ts`; aligned `popup.ts` private-host validation with `background.ts` (integer/IPv4-mapped IPv6/NAT64/ULA/link-local/multicast); cleaned up orphaned windows on `openDetachedPanel()` errors, skipped minimized window bounds in `detached-panel-background.ts` and `presentation-workspace.ts`, sanitized restored bounds, and tolerated concurrent closure on `panel:return`; guarded `setSelectionRange()` and `document` key targets in `detached-panel.ts`; guarded URL parsing in `coding-batch.ts` and `journal-automation.ts` and validated `pageRange()` bounds; added `CSS.escape` fallback in `automation-policy.ts`; and hardened `content.ts` coding-batch storage/URL handling, storage promise rejections, `response.data?.answer`, and `backendObserver` self-mutation filtering.
  - **Notebooks & Regression Tests**: Added `"keep_alive": -1` and public auth + `/api/chat` smoke verification to `notebooks/browser-assistant-kaggle-ollama.ipynb`, fixed the tunnel log file-handle leak in `notebooks/browser-assistant-colab-ollama.ipynb`, and added `server/test_v384_regressions.py` and `extension/v384-regressions.test.cts`.
  - **Known Advisory Note**: Upstream `linkedom@0.18.15` (devDependency used only for tests) still pulls `htmlparser2@^10.1.0` -> `domutils@^3.2.2` (advisories patched in `domutils@4.1.0+`), and PyPI latest `Pillow` remains `13.0.0` (no patched release above `13.0.0` available yet; this repo does not call `ImageMath`).

# Browser Assistant 3.8.3

- **Deep Scan (Text & Vision) Re-Audit & Second-Pass Fixes**:
  - **Scan (Text), Scan (Vision), and Ask**: Fixed `showCodingLanguageChoice` dropping `practiceType='code'` on Vision retries; blocked `visionScan()` from guessing `'cpp'` on `coding_language_required` / `coding_context_invalid` 422 fallbacks; aligned `allow_overview` and `web` code-review checks with `codingQuestion`; stopped `scanPage()` from prepending leftover Ask input onto structured MCQ/code scans; forwarded `requestedLanguage` on editorless `/solve` and `/solve` → `visionScan()` fallback; paused cleanly in single-question mode (`Shift+4` / `Shift+3`) on unconfirmed code questions; hid countdown/overlay badges during Ask screen captures; extended minimal-mode answer badges to `A–Z`; and removed a dead ternary in `readSummaryPageText()`.
  - **Backend Scan, Exports & Gemini Backup**: Shared `build_vision_messages()` inside `_solve_vision()` so Gemini multimodal fallback after Groq OCR/evidence 429s retains every prompt constraint, guidance block, and image-position mapping; ensured Gemini vision coding backup runs code review consistently for non-`web` languages even when `verify_answer=False` and `review_before_submit=False`; and fixed `_extract_js_exports()` to use the last `module.exports` assignment (including later non-object overwrites).
  - **Background, Editor Bridge, Panel & Tests**: Matched `orderingDrag` origin checks to `mcqSnippets`; skipped retries on `AbortError`, redirect errors, and `POST/DELETE /history`; prevented cross-question paste contamination in `pasteWholeCodeIntoEditor()` without shadowing fresh non-IDE solutions; rejected ambiguous bare filenames before suffix matching in `editor-bridge.ts` `matchUri` and used `queryAllDeep()` after clicking Explorer; serialized `pwBoundsSaveTimer` settings writes; preserved displayed automation runs on refresh failure; cleaned up unused `agenticOriginsSection` / `.pw-field-grid` and updated `assistant.d.ts`; added `server/test_v383_regressions.py` and `extension/v383-regressions.test.cts`; and updated stale synthetic fixtures in `scripts/test_topin_browser.cjs` and `scripts/test_pseudocode_browser.cjs`.

# Browser Assistant 3.8.2

- **Full-Repository Bug & Security Fix Release** covering the Chrome extension, FastAPI backend, Agentic V3 / MCP / OAuth / OmniMind, packaging, Docker, CI/CD, notebooks, and `tools/dev_agent`.
- **Security & Privacy**: Replaced plaintext `domDigest` values with a fixed-length 128-bit digest excluding sensitive fields; stripped `grant_id`/`approval_grants`/`planning_token` from MCP transport payloads; enforced `mcp:task` scope on `GET /mcp/audit`, registered client scopes and `refresh_token` grants in OAuth, client ownership checks before replay revocation, backend origin enforcement on task actions, OmniMind `./me/` filtering, strict URL/IP validation, Gemini/Kev secret redaction, `/ask` rate limiting, case-insensitive prompt boundary escaping, and bounded exponent evaluation.
- **Accuracy & Reliability**: Fixed `/solve-vision` `review_before_submit` / `code_reviewed` handling, Gemini backup verification parity, `writing_constraints()` MCQ false positives, reading-blank formats, `normalize_checked_answer()`, `study_tools._parse_object()`, `journal.py`, `gemini_client.py`, `kev_client.py`, Node/Express validators, tree-sitter masking, detached panel copy/checkbox controls, Presentation Workspace resizing/focus/Stop visibility, `editor-bridge.ts` CM6/`contenteditable`/EOL/`matchUri`, `agentic-monitor.ts` races, Colab/Kaggle notebooks (`keep_alive: -1`, `cloudflared` fallback, `/tmp/ollama-models`), `docker-compose.yml` persistent `/data` volume, `package_release.py` (includes `notebooks/` & `.github/`), `release.yml` per-version release notes, and `dev_agent` ACP `set_mode` handshake + bounded `read1(4096)` reader.
- Added regression tests in `server/test_v382_regressions.py` and `extension/v382-regressions.test.cts`.

# Browser Assistant 3.8.1

- Added [notebooks/browser-assistant-colab-ollama.ipynb](../notebooks/browser-assistant-colab-ollama.ipynb) for running Browser Assistant's authenticated native Ollama (`/api/chat`) backend on **Google Colab** (single `T4` / `L4` / `A100`) or **Kaggle** (`T4` / `T4 x2`) with **no ngrok account required** (Cloudflare Quick Tunnel with `localhost.run` and Pinggy fallbacks, plus optional Colab/Kaggle `ASSISTANT_API_TOKEN` Secrets or auto-generated 32+ char session token).
- Auto-selects `qwen2.5-coder:14b` for 12–25.9 GiB free VRAM and `qwen3-coder:30b` for >= 26 GiB free VRAM, verifies GPU availability with clear Colab instructions, verifies disk space, runs local and public auth + `/api/chat` smoke tests, and prints ready-to-copy `server/.env` settings (`ENABLE_OLLAMA_FALLBACK=true`, `OLLAMA_HOST`, `OLLAMA_MODEL`, `OLLAMA_API_KEY`, `OLLAMA_CONNECT_TIMEOUT_SECONDS=5`).

# Browser Assistant 3.8.0

- Completely removed the **Plan & Limits** popup card and Razorpay licensing/quota subsystem introduced in `v3.7.0`, restoring the extension popup and backend routes to the clean `v3.6.0` baseline.
- Retained the Chrome Web Store PNG icons (`16×16`, `48×48`, `128×128`), [PRIVACY_POLICY.md](PRIVACY_POLICY.md), and [CHROME_WEB_STORE.md](CHROME_WEB_STORE.md) (updated to match the licensing-free build).

# Browser Assistant 3.7.0

- Added optional **Razorpay Licensing & Freemium Quotas** (`LICENSING_ENABLED=false` by default) so hosted Chrome Web Store deployments can monetize cleanly:
  - **Server-Side Limits**: Free tier gets `FREE_DAILY_TEXT_LIMIT` (default `10`/UTC day) for text/ask scans; Pro unlocks Vision Scan, Coding Solutions, Reflective Journal, and Agentic V3 (with `PRO_DAILY_LIMIT=500` abuse cap). Enforces HTTP `402 upgrade_required` and `429 quota_exceeded` on the backend.
  - **Razorpay Checkout & Webhooks**: Adds `server/licensing.py` with SHA-256-hashed SQLite license storage, real Razorpay Orders API integration, HMAC-SHA256 payment verification, signed webhook fulfillment/auto-revocation on refunds, hosted `/billing/checkout` page (UPI, cards, netbanking), and `BILLING_ADMIN_TOKEN`-protected manual issue/revoke routes.
  - **Extension Plan & Limits Card**: Displays live Free/Pro status and daily usage, license activation/removal, and Upgrade button opening Razorpay Checkout in a tab (MV3 CSP compliant).
- Added **Chrome Web Store Readiness**: Generated `16×16`, `48×48`, and `128×128` PNG icons declared in `extension/manifest.json`, plus [PRIVACY_POLICY.md](PRIVACY_POLICY.md) and [CHROME_WEB_STORE.md](CHROME_WEB_STORE.md).
- Added automated test coverage in `server/test_licensing.py`.

# Browser Assistant 3.6.0

- Completely removed the **Privacy & Collaborative** card and all associated modes introduced in `v3.2.0`–`v3.5.0` (Privacy Mode, Share-Safe Mode, Private Workspace, Collaborative Mode, Recording Privacy Mode, and Privacy Settings), restoring the extension and backend to the clean `v3.1.13` baseline.
  - Removed the `Privacy & Collaborative` popup card, `privacy-core.js`, `private-workspace.*`, mode badges/overlays, `X-Assistant-Mode` middleware checks, `/health` mode metadata, and their mode-specific tests.
  - Retained the accurate `SERVER_API_TOKEN` and `SERVER_ALLOWED_EXTENSION_IDS` authentication guidance in [README.md](../README.md).

# Browser Assistant 3.5.0

- Added dedicated **Recording Privacy Mode** for demonstrations, tutorials, and screen recordings:
  - **Five Real Controls**: `Start Recording Privacy Mode`, `Stop Recording Privacy Mode`, `Restore Assistant` (explicit confirmation required), `Clear Temporary Data`, and toggleable `View Recording Mode Status`.
  - **Real Pause, Cancellation & Window Closure**: Cancels active AI requests (`AbortController` + `aiPauseEpoch`), blocks new AI/automation calls (`423 recording_privacy_mode_active`), closes floating sidebar, detached panel, and optional auxiliary extension windows (`private-workspace.html`, `history.html`), and clears temporary sensitive caches while preserving preferences and Private Notes.
  - **Verified Restore Workflow**: Stopping recording keeps the assistant safely paused (`REC·S` badge). Confirmed restoration reconnects and verifies backend `/health`, restores the compact assistant trigger, and never restarts cancelled/stale tasks.
  - **Backend Support & Honest Disclosure**: Added `X-Assistant-Mode: recording` rejection (`423`) in `server/local_security.py` and `recording_privacy_mode_supported: true` on `/health`. External recorders (OBS, Windows Snipping Tool / Game Bar, Camtasia, Loom) require manual activation; no recording or proctoring evasion.
- Added regression coverage in `extension/recording-privacy-mode.test.cts`, `scripts/test_recording_privacy_browser.cjs`, and `server/test_privacy_redaction.py`, and refreshed legacy auth/redaction wording in [README.md](../README.md).

# Browser Assistant 3.4.0

- Upgraded Share-Safe Mode with independent **Collaborative Mode (AI Active During Screen Sharing)**:
  - **Three Independent States (`NORMAL`, `PRIVACY`, `COLLABORATIVE_ACTIVE`)**: Explicit consent activates Collaborative Mode so AI processing, backend connectivity, and permitted browser automation stay active during authorized screen-sharing sessions without inheriting Privacy Mode's automatic shutdown or temp-data wipe. Privacy Mode remains fully independent and fail-closed.
  - **Visible AI Disclosure & Status Panel**: Displays an active `#assistant-collaborative-disclosure` status bar on shared webpages and a live 6-row `BROWSER ASSISTANT` status panel in both the popup and Private Workspace (`Collaborative Mode: ACTIVE`, `AI Processing: RUNNING/PAUSED`, `Backend Connection: CONNECTED/OFFLINE`, `Screen Sharing: ACTIVE (N)/MANUAL`, `Automation: ENABLED/DISABLED`, `Privacy Protection: ACTIVE`), paired with real controls (`Pause/Resume AI Processing`, `Stop/Enable Automation`, `End Collaborative Session`, `Open Privacy Settings`) and a redacted activity log.
  - **Multi-Session Sharing & Backend Separation**: Safely tracks multiple concurrent `getDisplayMedia` and Presentation Workspace sessions, handles permission denial and unexpected `track.onended`, sends `X-Assistant-Mode: collaborative` without disabling API routes, and rejects `X-Assistant-Mode: privacy` server-side with HTTP `423`.
  - **Restart Safety & Security Preserved**: Restores `COLLABORATIVE_ACTIVE` after restart (honestly clearing dead MediaStreams), keeps API-key/password/email/phone redaction and Private Workspace note/token leak prevention active, and never claims stealth operation, proctoring bypass, OS capture exclusion, or universal detection of third-party apps (Teams, Zoom, Meet, OBS, OS recorders).
- Added regression coverage in `extension/collaborative-mode.test.cts`, `scripts/test_collaborative_browser.cjs`, and `server/test_privacy_redaction.py`.

# Browser Assistant 3.3.0

- Added a dedicated **Private Workspace** window (`private-workspace.html`) separating personal settings, API configuration, and Private Notes from shared webpage tabs:
  - **Workspace Isolation**: Dedicated extension window with live Shared ↔ Private separation checks, `TRUSTED_CONTEXTS`-only window session state, strict `403` blocking of content-script access to `privateWorkspace:*` and `privacy:updateSettings`, and outbound AI leak detection blocking configured API tokens or Private Notes from `/solve`, `/solve-vision`, `/ask`, and `/journal`.
  - **Private Notes & Config**: Local CRUD, search, JSON export, and confirmed wipe for Private Notes (never placed in webpage DOM or cleared by temp-data cleanup), plus backend URL/password, connection test, coding language, and Agentic credential controls.
  - **Share-Safe Recovery & Deduplication**: Concurrent identical AI requests are rejected (`409 duplicate_request_prevented`). Interrupted AI/screenshot/automation operations record sanitized metadata only in `assistantInterruptedTasks` with idempotent **Recover tab** / **Dismiss** controls after explicit restoration — never auto-restarting cancelled tasks.
  - **Honest Capture Disclosure**: Explicitly notes that standard Chrome/Edge windows do not provide OS/browser capture exclusion and external desktop sharing/recording apps require manual Share-Safe activation (documented in `docs/PRIVATE_WORKSPACE.md`, removed in v3.6.0).
- Added unit and Edge/Chromium acceptance tests (`extension/private-workspace.test.cts`, `scripts/test_private_workspace_browser.cjs`).

# Browser Assistant 3.2.0

- Added production-grade **Privacy Mode** and **Share-Safe Mode** across the extension and backend:
  - **Real Pause & Cancellation**: Serialized privacy state machine (`NORMAL` -> `PRIVACY_ACTIVATED` -> `STOPPING_AI` -> `CANCELLING_AUTOMATION` -> `CLEARING_DATA` -> `WAITING_FOR_USER_AUTH` -> `RESTORING_NORMAL` -> `NORMAL`) with monotonic revision guards, `AbortController` cancellation of active AI/Agentic requests (no retries after abort), screenshot capture blocking/discarding, automation/editor/journal/Agentic shutdown, background polling pause, and sidebar closing.
  - **Share-Safe Lifecycle & Shortcuts**: Dedicated Share-Safe Mode toggle, configurable keyboard shortcut (default `Alt+Shift+P` with interactive Recorder), optional global command `privacy-share-safe-toggle` (`chrome://extensions/shortcuts`), opt-in Presentation Workspace auto-pause, and explicit `getDisplayMedia` browser share session tracking that stays locked awaiting user restore when sharing ends. Clearly discloses that external desktop apps (Teams, Zoom, Meet, OBS, OS recorders) require manual activation.
  - **Sensitive Data Protection**: Client-side and backend defense-in-depth redaction for API keys/tokens/JWTs/PEM blocks, password assignments, emails, phone numbers, and URL secrets; canvas masking for visible sensitive form fields in screenshots; temporary cache cleanup (`assistantAskMemory`, generated code cache, remembered backend questions, and tab session resume state) while preserving user preferences; and user-controlled saved history deletion.
  - **Browser Restart Safety & Modern UI**: Mid-transition or active Privacy Mode persists across restarts and fails closed to `WAITING_FOR_USER_AUTH`. Added accessible light/dark UI across popup, floating panel locked view, detached window, and history viewer.
- Added regression coverage in `extension/privacy-mode.test.cts`, `scripts/test_privacy_browser.cjs`, and `server/test_privacy_redaction.py`.

# Browser Assistant 3.1.13

- Fixed `HTTP 422: An independent solve could not confirm a valid displayed option.` on MCQs whose displayed radio/checkbox options contain shuffled embedded prefixes such as `Option C:` on row `A` and `Option A:` on row `B` (`server/vision_images.py`, `server/main.py`):
  - Updated `bind_displayed_choice` to bind embedded-label options accurately whether the model returns the outer row letter + full text, outer row letter + stripped body, verbatim embedded option text, or unique stripped body — while still rejecting conflicting letter/body pairs, duplicate-body swaps, and ambiguous bare letters.
  - Added `embedded_choice_label_guidance()` to text, vision, and independent verifier prompts when shuffled embedded `Option X:` labels are detected.
- Added regression tests in `server/test_vision_recovery.py`.

# Browser Assistant 3.1.12

- Fixed recurring `Vision Error: HTTP 422` (`qwen/qwen3.8-27b: The initial visual solve did not provide every answer.`) on `/solve-vision` (`server/vision_images.py`, `server/main.py`):
  - Normalized harmless answer wrappers (`Answer:` prefix, outer quotes, markdown bold) in `bind_displayed_choice` without relaxing conflicting letter/text rejection.
  - Added strict single-choice verbatim JSON format guidance to the initial vision prompt.
  - Added one clean strict-schema re-solve before giving up on initial format-only failures (still followed by full independent cross-checking).
  - Enabled configured Google Gemini multimodal backup (with independent cross-check) when Groq fails solely with a format-only `VisionUnconfirmedError`, while keeping Gemini disabled for disagreements, unreadable/cropped images, ambiguity, and missing context.
- Added regression coverage in `server/test_vision_recovery.py`.

# Browser Assistant 3.1.11

- Hardened the **Agentic V3 (Closed Shadow)** Hide/Show shortcut (`extension/src/agentic-monitor.ts`, `extension/src/background.ts`, `extension/manifest.json`, `extension/popup.html`):
  - Switched `Alt + Q` handling to `window` capture phase (with `document` fallback) and stopped blocking non-text `<input>` controls (`radio`/`checkbox`/`button`).
  - Added Chrome command `agentic-toggle` (configurable at `chrome://extensions/shortcuts`) routed securely via `agent:toggle` so it works even when focus sits inside an iframe or code editor.
  - Expanded regression coverage in `extension/phase2-agentic.test.cts`.

# Browser Assistant 3.1.10

- Changed the **Agentic V3 (Closed Shadow)** toggle shortcut from **`Alt + G`** to **`Alt + Q`** (`⌥Q`) (`extension/src/agentic-monitor.ts`, `extension/popup.html`, `extension/phase2-agentic.test.cts`) so it no longer collides with Chrome's built-in **Ask Gemini** (`Alt + G`) shortcut.

# Browser Assistant 3.1.9

- Added **`Alt + G`** (`⌥G`) keyboard shortcut to toggle **Agentic V3 (Closed Shadow)** Hide/Show (`extension/src/agentic-monitor.ts`, `extension/popup.html`):
  - Safely skips untrusted, repeat, composing, and active input/textarea typing events, cleans up on `unmount()`, and adds `Toggle Agentic V3` (`⌥G`) to the popup **Keyboard shortcuts** card.
  - Kept Agentic V3 buttons (`Authorize origin`, `Hide`/`Show`) crisp on a single line with `white-space: nowrap`.
  - Added regression coverage in `extension/phase2-agentic.test.cts`.

# Browser Assistant 3.1.8

- Fixed **QA Control** version mismatch messaging and button alignment (`extension/src/content.ts`, `extension/styles.css`):
  - Uses numeric version comparison so when the backend is newer than the loaded extension, the banner accurately asks you to reload the extension in `chrome://extensions` instead of restarting the backend.
  - Removed duplicate error text from the compact `#assistant-automation-status` line (still shown in the dedicated warning box below).
  - Updated the `Start automation` / `Pause` / `Stop` button row to a neat single-line grid (`1.45fr 1fr 1fr`) with `white-space: nowrap`.

# Browser Assistant 3.1.7

- Fixed unreadable white-on-white dropdown options in **QA Control → Coding language** (plus Journal and popup `<select>` menus) on dark webpages in Windows Chrome (`extension/styles.css`, `extension/src/content.ts`):
  - Added explicit light/dark `color-scheme` and solid `option`/`optgroup` foreground and background colors while keeping closed select boxes transparent and monochrome.

# Browser Assistant 3.1.6

- Fixed horizontal overflow in the toolbar popup **Authorized websites** list and cleaned up overall popup card styling (`extension/src/popup.ts`, `extension/styles.css`):
  - Converted each authorized site row into a contained two-row layout (URL + status pill on top, right-aligned `Verify` / `Revoke` buttons below) so controls always stay neatly inside the card.
  - Widened `body.assistant-popup` to `340px`, tightened borders/padding/focus rings, and unified monochrome button, input, and checkbox alignment across all popup cards.

# Browser Assistant 3.1.5

- Synced explicit, backend-verified Agentic V3 origin authorizations directly into **QA Control** (`extension/src/automation-policy.ts`, `extension/src/content.ts`):
  - Added `setAuthorizedOrigins`, `getAuthorizedOrigins`, and `isUserAuthorizedOrigin` on `BrowserAssistantAutomationPolicy` (ignoring non-`http(s)` and credentialed URLs).
  - When you click **Authorize origin** / **Verify** (or **Revoke**) in Agentic V3 or the toolbar popup, **QA Control** updates live to display `authorized:<origin> (Authorized ✓)` (or `<target-id> (Authorized ✓)` for built-in targets).
  - Kept the sync strictly one-way so `automation-policy.ts` `website:<origin>` fallbacks never grant Agentic V3 access, and preserved full backward compatibility for users with Agentic V3 disabled.
  - Added regression coverage in `extension/coding-automation.test.cts`.

# Browser Assistant 3.1.4

- Added backend-verified Agentic V3 website authorization stored in the isolated `authorized_origins` table in `agent_memory.db` (keeping `automation-policy.ts` and `scan_history.db` isolated):
  - Added `GET /agent/origins`, `POST /agent/origins`, and `POST /agent/origins/revoke` in `server/agentic_orchestrator.py` (requiring `trusted_user_gesture: true` and normalized plain `http(s)` origins), plus `authorized_origins_count` and `origin_allowlist_required` on `GET /agent/status`.
  - Enforced the backend allowlist by default (`AGENTIC_REQUIRE_BACKEND_ORIGIN_ALLOWLIST=true`, documented in `server/.env.example`), returning `403 origin_not_authorized` on `POST /agent/plan`, `POST /agent/tasks`, and `POST /agent/sessions/heartbeat` for unverified origins. Revoking an origin removes its active browser session heartbeats.
  - Updated `extension/src/background.ts` so tabs can only authorize/revoke their own origin and cannot list other authorized websites, while the trusted toolbar popup can inspect, verify, and revoke entries without accessing task execution routes.
  - Updated `extension/src/agentic-monitor.ts` to confirm backend verification before marking a site authorized, surface `Verify` for local-only entries, and sync revocations from the popup immediately.
  - Added an **Authorized websites** section inside the Agentic V3 card in `extension/popup.html`, `extension/src/popup.ts`, and `extension/styles.css`.
  - Added regression tests across `extension/phase2-agentic.test.cts`, `extension/phase2-security.test.cts`, and `server/test_phase2_agentic.py`, and updated existing Agentic backend tests to explicitly authorize fixture origins.

# Browser Assistant 3.1.3

- Added authenticated remote Ollama support (`OLLAMA_HOST` + `OLLAMA_API_KEY`) to connect the Kaggle GPU + ngrok model notebook (`qwen3-coder:30b` / `qwen2.5-coder:14b`) as an optional fallback:
  - Forwarded `host`, `Authorization: Bearer <OLLAMA_API_KEY>`, `ngrok-skip-browser-warning: true` (for ngrok hosts), and `stream=False` through `ollama.Client` in `server/main.py`.
  - Enforced HTTPS for non-loopback authenticated Ollama hosts, redacted `OLLAMA_API_KEY` in `server/local_security.py` and error output, surfaced a clear `OLLAMA_MODEL` mismatch hint, and added safe `ollama_remote` / `ollama_auth_configured` fields to `/health`.
  - Documented the variables in `server/.env.example`, displayed `Ollama ✓` in the popup when fallback is enabled (`extension/src/popup.ts`), and added regression tests in `server/test_maintenance.py`.

# Browser Assistant 3.1.2

- Updated the toolbar popup (`extension/src/popup.ts`) to display the connected backend version and Gemini backup status (`online · v3.1.2 (Groq ✓ · Gemini ✓)` or `Gemini —`) when reported by `/health`, while preserving compatibility with minimal mocks.
- Cleaned up popup form layout (`extension/styles.css`) so `Server URL`, `API password`, and `Agentic API token` labels and inputs stack cleanly full-width.

# Browser Assistant 3.1.1

- Fixed `Vision Error: HTTP 422: No answer was confirmed from the supplied question and evidence` (`qwen/qwen3.8-27b: no confirmed answer from the supplied evidence`) in `server/main.py`:
  - Recovers strict structured JSON from `message.reasoning` / `message.reasoning_content` when `message.content` is empty (never treating free-form prose as an answer).
  - Adds Groq text-model fallback for `general_scan` (`verify_answer=False`, `allow_overview=True`) when vision returns empty `[]` on readable page text without an explicit unreadable verdict, and surfaces text-fallback errors on coding scans.
  - Allows configured Google Gemini multimodal backup to handle empty non-refusal vision replies (still never overriding `VisionUnconfirmedError` disagreements, explicit unreadable verdicts, or strict-agreement MCQs) and cross-checks Gemini MCQ results when `verify_answer=True`.
  - Logs safe diagnostic metadata on empty vision replies for faster troubleshooting.
- Added regression coverage in `server/test_vision_recovery.py`.

# Browser Assistant 3.1.0

- Synced extension and backend features from `bharathwajverse/browser-assistant` (`v3.1.9`, commit `c0da416`) while keeping `JaswanthCodeHub/browser-assistant` metadata, CI/release workflows, `tools/dev_agent`, `SECURITY.md`, `.gitignore`, `docker-compose.yml`, and OmniMind read-only safeguards intact:
  - **Multi-question Backend IDE memory & smart Paste**: Remember up to 10 distinct questions on the same SPA URL (`Q1`/`Q2`/`Q3` switcher, `SOLVED`/`SAVED` badges, per-question files/commands, and remove controls), preserve read-only `.ace_editor` blocks, auto-capture backend questions, and route per-file **Paste** through `pasteEditorCode` (multi-frame/Sandpack/CCBP IDE) with automatic fallbacks.
  - **Prompt comments & backend generation hardening**: Require concise inline comments (no placeholder comments) and visible/hidden test-case verification, speed up multi-file Backend Development generation (`8192+` token budget, `low` reasoning effort), and harden `bcrypt`/`sqlite`/Mongoose `11000`/`CastError`/password-hash checks.
  - **Ask screen memory & study tools**: Added `/ask` with multi-turn memory, `Remember screen` persistent screenshot caching, response caching, and bounded retry budgets (`server/study_tools.py`).
  - **Optional Gemini backup & Kev router**: Added optional Google Gemini backup (`server/gemini_client.py`) and optional local Kev-0.8B routing (`server/kev_client.py`), plus improved Groq `401`/`402`/`400` error recovery and 3rd-model tie-breaking.
  - **Topin Tech, Sidus/Aurora & C++ DSA**: Added `CPP_DSA_SYLLABUS_GUIDANCE`, Topin IDE/coding detection, and Sidus/Aurora Reflective Essay/Journal handling.
  - **CCBP math/NumPy solvers & private history UI**: Added local exact matrix and NumPy index solvers, KaTeX/Unicode normalization, timed Skip unlock handling, and `extension/history.html` private history viewer.
  - **Security & test infrastructure**: Kept `SERVER_ALLOWED_HOSTS` gated behind `SERVER_API_TOKEN`, kept `questionImage` fetches out of the background worker, added `scripts/test_extension.cjs`, and kept all existing `v3.0.x` agentic/OmniMind/security behavior intact.

# Browser Assistant 3.0.24

- Prevent additional Express, SQLite, Mongoose, and Node Stream runtime failures (`server/main.py`):
  - Fixed a language-detection false positive in `code_language_mismatch` that could reject ES6 Node classes (`class ... extends Transform`) as Java.
  - Added cross-file CommonJS `require()`/`module.exports` compatibility checks (`_validate_js_cross_file_exports`), route-shadowing checks (`_check_route_shadowing`), Mongoose 7+/8+ deprecated connection option checks, and `require('body-parser')` guards.
  - Added single-file Node/Express/SQLite validation (`_validate_node_single_file`) to catch missing `express.json()`, unguarded `app.listen()`/`process.exit()`, global `app.use(authenticateToken)`, `db.run('SELECT ...')`, plain-text `/login` password checks, and bare relative SQLite DB paths.
- Added regression coverage in `server/test_coding_context.py`.

# Browser Assistant 3.0.23

- Harden Node.js/Express/Mongoose MVC backend generation (`server/main.py`, `server/coding_context.py`):
  - Added deterministic MVC validation (`_validate_node_backend_files`) to catch and repair omitted `server.js` Express exports (`module.exports = app`), top-level `.listen()` or `process.exit()` calls without `if (require.main === module)`, double router mount prefixes, `routes` `:param` vs controller `req.params` mismatches, missing HTTP `400` handling for Mongoose `ValidationError` and `11000` duplicate keys, missing `{ new: true, runValidators: true }` on updates, and bare `findById*` crashes (`CastError` 500) on schemas defining domain IDs (`bookId`/`gameId`/`movieId`).
  - Updated multi-file, system, and review prompts so `server.js` is included unless explicitly unmodified, `MONGODB_URL` uses safe fallback without overriding grader DB URIs via hardcoded `dbName`, and duplicate-key error metadata is safely guarded.
- Added regression coverage in `server/test_coding_context.py`.

# Browser Assistant 3.0.22

- Add **Terminal Commands — Setup & Run** generation and missing-file guidance (`server/coding_context.py`, `server/main.py`, `extension/src/content.ts`, `extension/src/detached-panel.ts`, `extension/styles.css`):
  - Automatically generate idempotent terminal commands (`mkdir -p ... && touch ...` for missing workspace files/folders, `npm install`, `node index.js` / `server.js` / `app.js`, and `ccbp submit NJS...`) plus clear step-by-step setup instructions whenever scanning multi-file or Node.js coding workspaces.
  - Display a copyable **Terminal Commands — Setup & Run** card inside both the floating assistant and separate workspace window, plus an inline missing-file creation command (`Copy cmd`) below any file card when **Paste** reports that the target file does not yet exist in the IDE Explorer.
- Add regression tests in `server/test_coding_context.py` and `scripts/test_coding_context_browser.cjs`.

# Browser Assistant 3.0.21

- Fix direct coding editor discovery, Sandpack nested-folder **Paste**, Vision rate-limit recovery, and tough Backend Node.js/Express/SQLite/MongoDB code generation:
  - Scope snippet exclusion to `#mark-down` / `[class*="CodingQuestionTabs" i]` / description containers (only excluding `#codingQuestionInfoContainer` when no nearby `Run`/`Submit` controls exist), traverse open Shadow DOM (`queryAllDeep`) and cross-origin iframes (`inspectAny`), expand Monaco (`getModels()`, React fibers, `.native-edit-context`), CodeMirror 6 (`cmTile`, React fibers), and Ace fallbacks, and automatically expand collapsed folders in Sandpack `.sp-file-explorer` before pasting into nested MVC paths such as `models/game.js` and `routes/gameRoutes.js` (`extension/src/coding-context.ts`, `extension/src/editor-bridge.ts`, `extension/src/background.ts`, `extension/src/content.ts`).
  - Tighten Node.js and code-review instructions (`server/main.py`) to enforce valid SQL clause order (`WHERE` -> `GROUP BY` -> `HAVING` -> `ORDER BY` -> `LIMIT`), whitespace-safe chunk boundary buffering in custom Node `Transform` streams, `mongodb-memory-server` / custom numeric ID routes, MongoDB aggregation + `$elemMatch` + `.populate()` + pagination, rate-limit `429`, TTL caching, and secure cookie patterns.
  - Improve `Scan (Vision)` resilience (`server/main.py`, `extension/src/answer-requests.ts`) by removing duplicate system prompt repetition inside `repair_messages` (preventing TPM `413` errors on multi-file repairs), parsing compound `Retry-After` cooldowns, falling back to text-model repair when vision repair hits rate limits or scrolled viewport checks, and avoiding double-period error punctuation.
- Add unit and Chromium browser regression coverage across `extension/coding-context.test.cts`, `extension/answer-requests.test.cts`, `extension/external-ide-routing.test.cts`, `scripts/test_coding_context_browser.cjs`, `scripts/test_vision_recovery_browser.cjs`, `server/test_coding_context.py`, and `server/test_vision_recovery.py`.

# Browser Assistant 3.0.20

- Fix `Scan (Vision)` coding review rejections (`HTTP 422: The code could not be confirmed against the screenshot`) on LeetCode and scrolled split-pane coding workspaces:
  - Capture `[data-track-load="description_content"]` / `#qd-content` statements cleanly (`extension/src/coding-context.ts`), prevent testcase/comment `<textarea>` fields from colliding with rich editors, keep document-level language checks scoped to explicit controls, and support single-model `monaco.editor.getModels()` inspection (`extension/src/editor-bridge.ts`).
  - Retry malformed vision code reviews without `json_object` constraints, fall back to `try_independent_code_review` against complete extracted `coding_context` when a scrolled/cropped screenshot causes a vision-review rejection, and surface the exact confirmation failure reason (`server/main.py`).
- Add regression coverage in `extension/coding-context.test.cts` and `server/test_coding_context.py`.

# Browser Assistant 3.0.19

- Restore the one-click **Paste** button next to **Copy** on generated code cards (`extension/src/content.ts`, `extension/src/background.ts`, `extension/src/editor-bridge.ts`): clicking **Paste** immediately inserts the card's code into the target CCBP IDE (`learning.ccbp.in` Ace/Monaco, same-origin `/ide/...` iframe, or matching `Open IDE` `ide.ccbp.in` tab), Sandpack file tab, or web-project editor without auto-submitting.
- Add unit and Chromium browser regression coverage across `extension/coding-context.test.cts`, `extension/external-ide-routing.test.cts`, `extension/maintenance.test.cts`, `scripts/test_coding_context_browser.cjs`, and `scripts/test_external_ide_browser.cjs`.

# Browser Assistant 3.0.18

- Fix false-positive `TODO` placeholder rejections on SQL `todo` table queries (`Todo Application`), cut duplicate `problem_text` token bloat in `context_instructions` for long multi-file problems (`Movie Management System`), avoid JS syntax-parsing `.env`/config files (`Employee Management`), and normalize synthetic `app/` diagram prefixes to workspace-root paths in CCBP Node MVC outputs.
- Enforce `bcrypt` hashing/comparison in SQLite JWT/Auth prompts, relative mounted sub-router paths + flattened `authorizeRoles` args in RBAC prompts, and `full_program` detection for `UTF-8 encoding` script tasks.
- Add regression tests across `extension/coding-context.test.cts` and `server/test_coding_context.py`.

# Browser Assistant 3.0.17

- Fix `Scan (Vision)` reliability on long scrollable multi-file backend and split-pane coding pages by preserving offscreen `SOURCE COMPLETENESS` across both primary generation and Vision code review when full `coding_context.problem_text` is supplied, and expanding the initial Vision token ceiling to `6144` for `multiple_files` tasks.
- Polish multi-file card rendering in the extension UI (`extension/src/content.ts`) so each named file card displays clean code and an independent Copy button without repeating the approach header across every file, and properly labels `TypeScript`, `HTML`, and `CSS` tabs.
- Add Vision multi-file regression coverage in `server/test_coding_context.py`.

# Browser Assistant 3.0.16

- Finalize CCBP Backend Development prompt guidance across all 31 Coding Practice workspaces (Modules 1–10): Mongoose `5.x` vs `7.x` handling, direct vs destructured middleware exports, `_id`/custom-ID `$or` lookups, `fs.stat`, `\bWord\b` word-boundary stream counts, SQLite `SELECT DISTINCT` / `|| 0` aggregates, and `index.js` / `server.js` entry-point mismatches against `package.json` `"main"`.
- Update Backend regression tests (`server/test_coding_context.py`) and documentation (`docs/CODING_ASSISTANCE.md`).

# Browser Assistant 3.0.15

- Expand same-origin IDE Explorer discovery to include `.html`, `.css`, and `.txt` workspace files alongside code/JSON files, and broaden `ccbp submit NJS...` DOM container matching for Backend Coding Practice pages.
- Incorporate verified CCBP `Open IDE` workspace layouts (`server.js` at workspace root vs `app/` markdown trees, `index.js` standalone `fs`/stream scripts without `module.exports` vs Express `module.exports = app;`, `MONGODB_URL` + `dbName` + `require.main === module` guards, and custom-ID vs `_id` / `filter=field:val` Mongoose patterns) into prompts and context guidance.
- Update Backend IDE documentation and regression coverage in `extension/coding-context.test.cts` and `server/test_coding_context.py`.

# Browser Assistant 3.0.14

- Add read-only support for same-origin IDE `<iframe>` workspaces (including CCBP `Open IDE` Monaco editors and Explorer metadata) while keeping cross-origin frames isolated.
- Incorporate verified CCBP Backend Development Reading Material and `Open IDE` conventions into Node.js single-file and multi-file prompts (`bcrypt` + `sqlite` vs `bcryptjs` + `mongoose`, `{ new: true }`, numeric/regex filters, `stream.Transform` + `pipeline`, and matching workspace `module.exports`).
- Add regression tests for same-origin IDE iframe inspection and Backend Reading Material prompt rules.

# Browser Assistant 3.0.13

- Add full read-only scan support for CCBP Backend Development `Open IDE` coding pages (`#codingQuestionInfoContainer` and `ccbp submit NJS...`), preserving `.ace_editor` markdown example snippets, detecting single-file `fs`/Streams/Express/SQLite tasks as well as multi-file Mongoose MVC (`models/`, `controllers/`, `routes/`, `middlewares/`) tasks.
- Add concise Backend Development conventions to Node.js coding prompts (CommonJS exports, SQLite camelCase response mapping, exact route slashes/status codes/`console.log` outputs, and omitting pre-provided scaffold files) and align `backend` syllabus metadata in `server/journal_syllabus.json`.
- Add regression coverage for CCBP `Open IDE` Node.js `fs` and MVC multi-file authorization scans.

# Browser Assistant 3.0.12

- Support React `.tsx` syntax and JSX spread attributes (`{...props}`) inside multi-file TypeScript project validation, skip stdout-only sample matching for `multiple_files` projects, infer the primary JS/TS code language when markup/style tabs are active in Sandpack workspaces, and read `value.sandpack.files` from Sandpack React context when available.
- Add regression coverage for TSX multi-file projects and Sandpack markup-tab language inference.

# Browser Assistant 3.0.11

- Support Sandpack and split-pane multi-file coding workspaces in read-only Text and Vision scans (`extension/src/coding-context.ts`, `extension/src/editor-bridge.ts`), preserving read-only Ace example snippets inside problem descriptions, resolving split-pane description panels, reading CodeMirror 6 `cmView` editors without global `window.EditorView`, and inspecting Sandpack file explorers and active file metadata.
- Support generic multi-file coding solutions (`multiple_files` with named `files` responses) in `server/coding_context.py` and `server/main.py`, including Node.js/Express/SQLite/Mongoose/stream prompt guidance, per-file syntax and language validation, JS/TS spread/rest completeness handling, and `files`-preserving retry/review cycles.
- Add extension, Chromium browser, and backend regression coverage for Sandpack split-pane extraction and multi-file validation.

# Browser Assistant 3.0.10

- Correct Groq HTTP error classification: rate-limit token counts such as `4030` no longer trigger a global permission cooldown. Keep genuine access denials protected and allow alternate permitted models after explicit model restrictions.
- Add regression tests using SDK responses for rate limits and access denials. No provider credentials or security settings changed.

# Browser Assistant 3.0.9

- Bind Text and Vision coding scans to one validated, fresh editor/problem context; preserve selected language versions, SQL dialects, starter interfaces, and provider fallback requirements.
- Add read-only Monaco, Ace, CodeMirror 5/6 (when its public API is exposed), textarea, contenteditable and marked starter-code adapters. Prefer focused or uniquely actionable editors; request a language explicitly when evidence is missing/conflicting.
- Reject mismatched language metadata, supplied interface changes, incomplete editor reads, stale code/problem/language contexts and response IDs. Offer one-scan language overrides and copy individual named files.
- Keep existing security controls and configuration; add no permissions, credentials, dependencies or automatic insertion/submission behavior.

# Browser Assistant 3.0.8

- Empty page text goes straight to the existing Vision fallback. If the page or question changes during the handoff, the scan stops.
- Text Scan, Vision Scan and coding requests show the backend's verification or field validation message. The task monitor identifies privacy policy rejections and shows the reason.

# Browser Assistant 3.0.7

- Add opt-in Multi-Display **Presentation Workspace** (`extension/src/presentation-workspace.ts`) for dual-monitor setups and single-display presentations using standard Chrome `system.display` (read-only display geometry) and `chrome.windows` placement APIs.
- Support explicit selection of **Presentation Display** and **Workspace Display**, scaled spatial arrangement preview, strict `workArea`-clamped bounds across differing resolutions/orientations/DPI scaling, automatic fallback on monitor disconnect or single-display laptops, light/dark themes, adjustable dimensions, Start/Stop/Restore Default Layout controls, and native sharing guides for Microsoft Teams, Google Meet, Zoom, OBS Studio, and Windows Screen Recording.
- Preserve all `3.0.6` features and security controls unchanged (`server/agentic_oauth.py` signed DCR, read-only MCP, `tools/dev_agent` checkpoint recovery, Groq/Ollama pipelines, QA Control, journal prompts, and six subject syllabi). Note: automated browser/unit display tests use mocked multi-monitor topologies on a single-screen Windows host; physical two-monitor hardware validation requires attaching a second monitor.

# Browser Assistant 3.0.6

- Resolve OAuth 2.1 client registration loss across ephemeral container restarts and Render deployments by issuing HMAC-SHA256 signed Dynamic Client Registration IDs (`ba_c1_...`) and deterministic key-bound confidential secrets (`ba_sec_...`), while preserving PKCE `S256`, exact `redirect_uri` allowlisting, CSRF protection, rotating refresh-token security, read-only MCP enforcement, and fail-closed rejection of unknown `client_id` values (`server/agentic_oauth.py`, `server/test_phase7_oauth_persistence.py`).
- Provide disabled-by-default optional Turso HTTP `/v2/pipeline` persistence (`MCP_OAUTH_TURSO_URL`, `MCP_OAUTH_TURSO_AUTH_TOKEN`) with strict HTTPS/SSRF protection and secret redaction (`server/local_security.py`, `server/.env.example`). Note: without optional external storage enabled, client registrations (`ba_c1_...`) persist across deploys while issued tokens still require container SQLite or external storage.
- Strengthen standalone development-worker continuity (`tools/dev_agent`) with verified fixture checkpoint recovery (`load_checkpoint`, `--recover-checkpoint`) and bidirectional `antigravity_acp` <-> `codex_cli` continuity and dual-unavailability tests.

# Browser Assistant 3.0.5

- Add per-session isolated Antigravity ACP development-worker support (`antigravity_acp`, `--worker agy_acp`) in `tools/dev_agent/coordinator.py` using `--gemini-dir <temp_dir>`, `--app-data-dir ba-iso-cli`, `--include-default-customizations=false`, `--sandbox`, and `session/set_mode("plan")`, while keeping `agy -p` print mode strictly fail-closed whenever global MCP servers are enabled.
- Add read-only Google OAuth/quota inspection (`agy login --status`, `agy usage --json`) with account-identifier redaction and verify bounded Codex <-> Antigravity subscription continuity, process-tree containment, cancellation cleanup, and schema verification.
- Upgrade dev-only transitive dependency `css-what` to `8.1.0` in `package-lock.json`, resolving all reported `npm audit` advisories while leaving runtime dependencies and existing `v3.0.3` / `v3.0.4` release tags untouched.
- Fix an SPA instructor-lobby transition race in `extension/src/content.ts` (`waitForReadableQuestion` revalidating `WAITING_FOR_INSTRUCTOR` navigation prior to state transition) with regression test coverage in `extension/class-quiz-wait.test.cts`.

# Browser Assistant 3.0.4

- Include all `3.0.3` MCP version/authentication metadata, OmniMind Windows compatibility (`omnimind_windows_bridge.mjs` and `omnimind_atomic_move.py`), non-blocking stdio teardown, Chrome OAuth redirect interception, release packaging sync, and standalone isolated `codex_cli` / `tools/dev_agent` worker coordination improvements.
- Fix cross-platform POSIX/Linux Codex executable discovery assertion in `tools/dev_agent/test_coordinator.py`, add single-worker OS lock duplicate prevention (`_execution_guard`), add opt-in bounded single transient-network retry (`--retry-transient`), and resolve expected MCP runtime version dynamically from `extension/manifest.json`.
- Supersedes unpublished tag `v3.0.3` (`676379f`), whose Linux CI/Release run failed on the Windows-only `.exe` test path assertion prior to publication.

# Browser Assistant 3.0.3 (superseded tag; unpublished)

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
- Publication, remote deployment, live ChatGPT/Claude web connector execution, and laptop-off agent execution remain pending explicit approval or unsupported locally.

# Browser Assistant 3.0.2

- Fix Chromium CSP `form-action` blocking of OAuth `POST /oauth/authorize` `303` callback redirects (`server/agentic_oauth.py`) by explicitly permitting `'self'`, the validated client `redirect_origin`, and trusted MCP callback origins while preserving `default-src 'none'`, `frame-ancestors 'none'`, mandatory `S256` PKCE, single-use CSRF validation, `600s` request TTLs, timing-safe operator authentication, and `MCP_READ_ONLY_TOOLS_ONLY` safeguards.
- Add regression tests verifying strict consent CSP headers and `400 Authorization Expired` rejection on expired OAuth requests (`server/test_phase7_mcp_oauth.py`), validated end-to-end with real Chrome form submission, official `@modelcontextprotocol/sdk`, Docker, extension tests, and Python unittest suites.

# Browser Assistant 3.0.1

- Add an opt-in, default-disabled OAuth 2.1 + PKCE (`S256`) authorization server (`server/agentic_oauth.py`, gated by `MCP_OAUTH_ENABLED=false` and `MCP_OAUTH_ADMIN_PASSWORD`) supporting `RFC 8414` discovery metadata, `RFC 7591` Dynamic Client Registration for trusted remote MCP client origins, `RFC 7009` revocation, single-use authorization codes, rotating refresh tokens, and replay-triggered family revocation alongside existing `MCP_API_TOKEN` Bearer authentication.
- Add safe read-only remote MCP filtering (`MCP_READ_ONLY_TOOLS_ONLY=false` by default) and `assistant_search_documentation` (offline allowlisted markdown search over repository documentation) so remote MCP deployments can expose only health, capability, documentation, and sanitized page-summary tools while rejecting mutating/planning actions (`403 read_only_mcp_mode`) and preserving `OMNIMIND_ENABLED=false` and `CLOUD_BROWSER_ENABLED=false`.
- Preserve all V3.0.0 QA Control, Text Scan, Vision Scan, answer verification, SQLite history, journal drafting, and six-subject (`60`-module) syllabus protections as well as retired ERP/mobile removals.

# Browser Assistant 3.0.0

- Introduce opt-in Agentic V3.0 task orchestration (`AGENTIC_V3_ENABLED=false` by default) featuring deterministic goal/origin policy checks, latency- and privacy-aware model routing across Groq and optional Ollama, structured task plans, before/after DOM evidence verification, failure classification, bounded retries/replanning, and cancellation.
- Add standards-compliant Streamable HTTP MCP `v2025-11-25` support (`MCP_SERVER_ENABLED=false` by default) exposing `15` `assistant_*` tools with schema-validated error envelopes, RFC 9728 OAuth protected-resource discovery metadata, per-session and per-principal ownership isolation, and strictly scoped `SERVER_API_TOKEN`, `AGENT_API_TOKEN`, and `MCP_API_TOKEN` credentials.
- Integrate an optional stdio client for an external OmniMind MCP Brain (`OMNIMIND_ENABLED=false`, `OMNIMIND_READ_ONLY=true` by default) providing principal-isolated context lookup, secret redaction, `Me/` private-note exclusion, write approval gates, and transparent SQLite fallback.
- Strengthen execution safety and cloud readiness: reject forged actor/privilege parameters and cross-origin/cross-principal state probes, enforce `principal_hash` ownership on browser sessions, validate trusted proxy headers and exact Render/Koyeb hostnames, harden `CloudBrowserTransport` against SSRF while keeping `CLOUD_BROWSER_ENABLED=false`, and update the non-root Docker image for automatic `0.0.0.0:$PORT` PaaS binding.
- Retire ERP assignment tracking, mobile PWA/QR pairing, Web Push/VAPID/ntfy.sh reminders, the separate mobile cloud gateway, and the hourly ERP GitHub Actions scheduler. Existing QA Control workflows, Text Scan, Vision Scan, mathematical/matrix/fraction/code verification, SQLite history, the journal prompt, and all six subject syllabi (`60` modules) remain preserved.
- Verification uses mocked providers, isolated temporary databases, Docker container tests with an official `@modelcontextprotocol/sdk` client, and local Chromium fixtures; live external SaaS connectors and public cloud deployment require explicit user authorization and live HTTPS/OAuth configuration.

# Browser Assistant 2.9.62

- Fix numeric matrix questions whose raw TeX/MathJax rendering changed the extracted question identity during an answer request. Read every matrix in an inline equation, retain labels and signs, remove duplicate renderer text and normalize equivalent TeX/MathML numeric layouts to the same row-separated representation.
- Preserve the existing stale-answer check: changing a matrix value or option order still discards a pending answer. This change does not bypass question identity, verification or selection safeguards. Unsupported/symbolic structures are not guessed into numeric matrices.
- Recognize complete numeric DOM matrices when independently binding TeX answers; use exact rational matrix values, not approximate decimal matching. Code-output contexts remain excluded from the new DOM-matrix recognition path.
- Regression tests cover multi-matrix blocks, equivalent re-rendering, repeated extraction, changed cells/order and Text/Vision answer binding. Synthetic Chrome tests change the matrix rendering during a mocked answer request and verify both recovery and stale-answer rejection without any selection or submission.

# Browser Assistant 2.9.61

- Fix a false incomplete-code rejection for documented Python functions, including linear vector combinations whose copied docstring contains `c1*v1 + ... + ck*vk`. The validator previously rejected every occurrence of three dots or a Unicode ellipsis before independent review, even when the implementation was complete.
- Inspect Python syntax to distinguish prose/string content from actual Ellipsis placeholder values. Accept documented formulas, comment text, literal output strings, NumPy-style ellipsis indices and variadic tuple type annotations. Keep standalone ellipsis bodies, `return ...`, assignment placeholders, malformed source and other incomplete logic blocked. Code is not rewritten or executed by this check.
- Preserve the starter signature, syntax checks, sample review, correction limits and independent pre-submission review. Regression tests cover direct validation, bounded placeholder repair and a weighted-vector function with traced samples. The PR #26 rollback and previous return-value/fraction fixes remain in place.

# Browser Assistant 2.9.60

- Fix fraction-based math scans that could fail exact option binding before their independent check. Preserve a single TeX annotation or structural MathML fraction, including its sign, instead of joining MathML, annotation and visual renderer copies into unreadable text. Existing numeric matrix extraction remains in place.
- For identified scalar math questions, bind exact rational equivalents such as TeX fractions and plain `59/6`. Keep wrong signs, denominators, conflicting option letters and different units unconfirmed. Unit omission is accepted only when every displayed numeric choice has the same unit. Duplicate numeric choices remain ambiguous when no letter disambiguates them. No approximate decimal tolerance or expression evaluation is introduced.
- Text/Vision still independently confirm the answer and return the original displayed option text. Code-output questions keep exact formatting comparisons. Regression tests cover fraction extraction, value/unit rejection, canonical binding and the verified Vision route; synthetic Chrome QA uses mocked API responses and makes no course selection or submission.

# Browser Assistant 2.9.59

- Fix a confirmed review loop for function-only Python questions such as column-vector conversion. Production logs showed correct nested-list values rejected because Python list representation differed from the judge's NumPy-style sample display; later corrections changed the function to return strings or arrays and were rejected for violating its list return contract.
- For an explicit list-returning top-level Python starter with finite numeric nested-list samples, compare predicted return values by element values, ordering, row lengths and shape. Parse a small numeric display grammar without evaluating code. Preserve exact stdout comparison for full programs and unsupported formats. Wrong values, shape and unconfirmed reviews still fail.
- Generation and correction instructions preserve the original signature and plain-list return type, explain serialized argument displays, and omit stdout line-width repair hints for returned lists. No driver, print formatting or NumPy dependency is added to match the judge's display.
- Offline tests cover the false-rejection case, wrong shapes, string-return correction, unsafe/malformed displays and strict ordinary stdout formatting. The PR #26 rollback, hosted API authentication and earlier answer-verification safeguards remain in place.

# Browser Assistant 2.9.58

- Revert PR #26, merge commit `dc9d4195fcda00a19270ba3b2dd7aee4a7e66797`, at the user's explicit request. Restore the application behavior from the first parent, release 2.9.53, while keeping the later authenticated Render connection repair.
- Remove the merge's application request-budget cap, which produced the reported HTTP 422 pause, along with its Ask/study tools, new history page/scratchpad, launchers, watchdog and associated automation/UI changes. The follow-up 2.9.57 budget accounting wrapper is also removed because the budget feature it depended on is being reverted. Provider quotas, bounded provider retries and answer verification remain in force.
- Preserve existing server URL/password settings, exact Render hostname authentication and invalid-URL/redirect safeguards. No local server or startup task is installed or launched by this release. Earlier scan, coding and Vision clarification fixes through 2.9.53 remain available.
- This is a new revert commit and version; existing commits and tags remain in Git history. The 2.9.57 package publishing check stopped before release assets were created. Version 2.9.58 delivers the final requested rollback instead of that superseded update.

# Browser Assistant 2.9.57

- Fix reproduced false per-request output-budget exhaustion: previously every Groq attempt permanently charged its requested maximum even when it returned a short completion. Text, Vision and transport retries now share a single reserve/settle wrapper. Successful responses charge reported completion usage and release unused capacity for subsequent verification.
- Known HTTP 401/402/403/413/429 rejections release their unused output reservation but still count toward the existing attempt limit. Timeouts, unknown usage, malformed usage and uncertain failures keep conservative reservations. Settlement happens only around the SDK call, so a later failed validation or nested retry cannot refund an earlier completed generation twice.
- Attempt and output caps are retained at their existing defaults. A genuine budget exhaustion leaves the answer unconfirmed and identifies the application allowance rather than suggesting that a small question must be shortened or that a provider quota reset will fix it. Provider rate limits and answer verification remain enforced.
- Offline regression coverage includes short-answer verification, key rotation, unknown usage, real budget caps, nested truncation retries and the Vision path. The reported production request's exact call sequence could not be read because Render's log retrieval was unavailable; no live course answer or submission was used to test the accounting fix.

# Browser Assistant 2.9.56

- Fix the hosted-connection regression introduced by the local-feature merge: the running Render backend rejected its public hostname with HTTP 400, and the latest extension had stopped reading saved backend settings. Restore the Backend connection popup and saved HTTPS URL/API password forwarding for health, scans and other allowed routes.
- The backend accepts Render's documented exact `RENDER_EXTERNAL_HOSTNAME` only when `SERVER_API_TOKEN` is configured; it does not trust arbitrary Render tenants or forwarded host headers. Requests still require the configured bearer password and a permitted origin. Custom hosted domains use `SERVER_ALLOWED_HOSTS`. Local loopback defaults and the extension-owned private history boundary remain in place.
- Invalid remote URLs are blocked rather than silently redirected to a local API. Requests refuse redirects, preventing private payloads from moving to another server. No credentials are included in this release.
- Regression coverage includes hosted health/inference routing, bearer authentication, host/origin rejection, local defaults, private history restrictions and synthetic Chrome popup settings. Existing local tools and upstream changes from 2.9.54–2.9.55 are retained.

# Browser Assistant 2.9.55

- The Scan History button opens the extension-owned history page. Saved scans load and clear there without exposing history from other websites to a content script.
- The scan panel includes a code scratchpad for manual drafts. Its text stays in the panel when it rerenders during the current page session.
- The isolated Chromium safety test now covers the working history flow, failed and confirmed deletion, stored markup shown as text, and exact code transfer.
- Fork maintainers can run the full CI workflow manually if automatic pull-request checks are unavailable.

# Browser Assistant 2.9.54

- Merges upstream changes through 2.9.53, including strict manual scan verification, Vision recovery, sentence rearrangement, keyword transformations, external IDE safety, and word-limited writing checks. Local history, practice helpers, and launcher tools remain available.
- The panel now offers Ask for general typed questions. It sends only the question and displays the answer as text. The webpage Summary control is removed. Existing Text and Vision scans continue to use detected page questions.
- QA Control recognizes jumbled events as ordering questions, checks the order, and supports both Select only and Answer & submit modes.
- Text and Vision requests share an explicit Groq call/output reservation budget. When all keys are cooling down, the API returns a rate-limit response with Retry-After. Oversized questions fail clearly instead of being silently shortened.
- Ask uses the active model wrapper with its 1024-token output cap. QA Control receives cooldown seconds in the response body. General scans preserve the typed question while fitting the 60,000-character API limit; full-page Vision sends at most five images.
- Automated regression checks use mocked providers and local fixtures. They do not establish perfect answer accuracy or an unlimited provider quota. App 2 compatibility was not tested because no App 2 integration interface is available.

- Integrates upstream 2.9.53 Vision clarification: strict single-choice disagreements receive one bounded blind review and confirmation; genuinely ambiguous or incomplete evidence still withholds an answer.

# Browser Assistant 2.9.53

- Strict single-choice Vision scans no longer stop immediately on the first pair of conflicting valid options. One clarification review and one fresh independent confirmation re-solve from the original evidence without seeing prior candidate answers or each other's reasoning. Both must explicitly rule out ambiguity, provide reasoning and bind the same exact displayed option. Merely repeating an option without this review remains insufficient.
- Primary and independent prompts distinguish stated/default conditions from extra assumed runtime states. If missing conditions can change the answer, scans report that the question needs clarification rather than suggesting the screenshot alone is at fault. This includes readable-stream questions whose answer depends on paused versus flowing mode; no question-specific answer is hardcoded.
- Normal agreement uses the same number of calls. Recoverable disagreement uses at most two additional verification calls per model and may take longer or consume more quota. A failed review or genuine ambiguity leaves the answer unconfirmed. Typed answers, sentences, checkbox questions and chart comparison contracts retain their existing safeguards. Model agreement cannot guarantee correctness.
- Regression checks use mocked providers and synthetic browser fixtures; no live assessment is filled or submitted.

# Browser Assistant 2.9.52

- MCQ response repair now preserves the original question and answer format. It no longer asks for Python implementation code after a non-code answer fails validation. Nonempty malformed responses get a bounded format repair; explicit empty answers remain unconfirmed.
- A Vision completion that reaches its output limit gets one retry with a larger budget (capped at 8192 tokens), unchanged evidence and a compact-JSON reminder. Recovered answers still require normal verification. Confirmed disagreement is not retried into acceptance.
- Primary and independent visual solves can use full supplied code/question text for portions outside the screenshot viewport. Actual chart/image facts still require readable visual evidence. Typed-answer checks reject option labels and preserve signs, case and significant spaces.
- Failed scans distinguish disagreement, unreadable evidence, incomplete context, invalid output, exhausted output budget and writing-review failure. These changes fix reproduced recovery gaps; they cannot guarantee every model answer or eliminate genuine uncertainty.
- Regression tests use mocked providers and locally fulfilled browser fixtures. Chrome 158.0.8127.108 checks verify useful errors, successful verified recovery, and no displayed answer when agreement is absent. No live course submission was used.

# Browser Assistant 2.9.51

- Recognize writing prompts with an explicit word range, including 100–140-word reviews and essays. Preserve the full instructions and notes, request a finished response, and use the existing single-field fill/submission flow after verification.
- Text and Vision check word count mechanically and review the candidate for coverage, relevance, style, coherence and grammar. Open-ended writing uses a candidate review rather than exact wording agreement between independently generated drafts. Failed or uncertain review leaves the answer unconfirmed; it does not guarantee a particular score.
- Synthetic essay/review browser checks passed on Chrome 158.0.8127.107. Backend checks use mocked providers and cover word-count rejection, missing review criteria and independent candidate review. No live assessment was submitted.

# Browser Assistant 2.9.50

- Reading keyword transformations with "Write the answer for sentence (1/2/3)" now connect the numbered source blanks and required words to their matching answer boxes. No extra two-to-five-word restriction is inferred when the page does not state one.
- The existing grouped-answer flow independently verifies all phrases before filling any field, confirms every entered value, then uses the shared Submit. Missing fields, duplicate numbering or an unconfirmed answer prevent group submission.
- Chrome 158.0.8127.107 synthetic practice checks covered three matching boxes, complete-group submission and no writes/submission when the third answer was unconfirmed. Providers and submission were mocked; no live assessment was submitted.

# Browser Assistant 2.9.49

- Text and Vision scans recognize slash-delimited jumbled sentences with a textarea as sentence rearrangement. Prompts and visual verification request the complete typed sentence, with no invented option letter or option list.
- Sentence candidates must use every supplied fragment exactly once, including duplicate words and complete multiword fragments. Independent solves must agree on the word order. Only initial capitalization and final sentence punctuation are cosmetic in this mode; ordinary exact-value and code-output comparisons retain their existing behavior.
- Missing fragments, changed words and unresolved order disagreements remain unconfirmed with sentence-specific guidance. Manual scans display an answer without filling or submitting the practice field.
- Synthetic Text/Vision browser checks passed on Chrome 158.0.8127.37 with mocked providers and screenshots. Backend checks cover duplicate/omitted/added words, inflection changes, fragment integrity and capitalization/punctuation variants. No live course submission was used for QA.

# Browser Assistant 2.9.48

- Pseudocode MCQ hydration now keeps inline values such as the deletion target `15` and complete tree inputs alongside the full editor model. Those values are also retained in question identity, preventing an old answer from targeting an otherwise similar question with a different input. Long prompt inputs are no longer silently cut at 12000 characters.
- Single-choice code and complexity practice/review questions require independent answer agreement before selection. Text and visual verification use the actual supplied branches and inputs, distinguish height H from node count N, and check general versus worst-case costs rather than assuming a balanced tree or a particular two-child replacement method.
- Checkbox code questions require agreement with the original solve; repeating a disagreeing checker no longer replaces its answer. Text verification requires an independent model. Unavailable checks leave the question for review.
- Chrome 158.0.8127.37 QA used split-pane synthetic BST questions, horizontally clipped input and offscreen model source. Missing/disagreeing agreement produced no selection or submission. Provider and grading responses were mocked; no live course submission was used. These safeguards reduce unchecked answers and do not guarantee every answer is correct.

# Browser Assistant 2.9.47

- External Node.js IDE exercises such as Read and Print Directory now open the matching IDE, inspect a unique JavaScript target and its current source, and generate code for that file. An explicit filename in the question takes priority; generic filesystem exercises no longer inherit app.js/Express assumptions.
- Reviewed code is written only when the original file still matches the inspection. Full Monaco replacements have undo boundaries. Multiple target files, unreadable nonempty editors, read-only files and intervening edits require review.
- The terminal checks the exact saved SHA-256 and runs `node --check` before the question's `ccbp submit` command. Completion requires a new successful matching grading report. This flow currently supports a single JavaScript file; model review does not guarantee passing every test.
- Verified on Chrome 158.0.8127.37 using locally fulfilled IDE fixtures and mocked editor/terminal responses, plus extension and backend regression suites. No live course submission was used for QA.

# Browser Assistant 2.9.46

- Manual Text Scan and Vision Scan request strict agreement for detected single-choice questions. Answers are displayed only when verification and agreement flags are present and the exact option matches. Text uses a separate model; vision uses blind repeated visual checks with the configured model.
- Preformatted question code is retained in manual requests even without Ace/Monaco editor snapshots. Uncertainty and disagreement produce an error rather than displaying an unconfirmed answer. These checks reduce unchecked answers but do not guarantee correctness.

# Browser Assistant 2.9.45

- CCBP classroom single-choice quizzes request strict agreement and pause before selecting anything when it is unavailable. Text confirmation uses another model; a disagreeing verifier cannot overrule the first answer through repeated identical guesses. Ordinary practice keeps its existing verification behavior.
- Classroom code MCQs now hydrate and recheck full editor models. Question and option code retains line breaks/indentation, and backend option parsing accepts complete multiline bodies with sequential labels.
- Visual single-choice confirmation binds answers to the displayed options. Existing diagram readability, checkbox, ordering and chart arithmetic checks remain in place.
- The results-only screenshot cannot identify the three incorrect answers. These safeguards address reproduced pipeline gaps; model agreement is not proof of correctness or a 5/5 guarantee. Review questions paused for disagreement.

# Browser Assistant 2.9.44

- Coding automation no longer mistakes Python placeholder comments for required function signatures.
- Incomplete C++ class starters are balanced for interface extraction; accidentally appended top-level Python code is excluded from the C++ starter instructions. This repair applies only to starter context, not generated code. Selected-language syntax, class names, access, parameter types and signature validation remain enforced.

# Browser Assistant 2.9.43

- Vision sends complete images at a maximum dimension of 1600 pixels. If a provider rejects input size, it retries at 1280 then 1024 pixels, preserving every image and the full question/options.
- An input that still exceeds the provider limit returns HTTP 413 with clear guidance; automation does not replay that same oversized request. Provider quotas still apply, and unreadable evidence remains subject to existing validation.

# Browser Assistant 2.9.42

- Configure `GROQ_API_KEY` and optional `GROQ_API_KEY_2` through `GROQ_API_KEY_7`. Empty, duplicate and placeholder values are skipped. Provider limits still apply.
- Automation waits for a vision provider's explicit cooldown (up to five minutes per wait) and retries answer generation up to three total attempts. Stop cancels waiting; changed questions cannot receive stale answers.

# Browser Assistant 2.9.41

- The popup can save a hosted HTTPS backend URL and its API password, while leaving existing local `127.0.0.1:8000` use unchanged.
- A public Render backend requires `SERVER_API_TOKEN`; requests without the matching Bearer password are rejected before any model call.

# Browser Assistant 2.9.40

- Coding description extraction removes hidden content and Ace measurement/input/gutter text. Read-only Ace examples are converted to separate source lines instead of concatenating editor internals into the prompt.
- Sample spaces and line breaks are preserved, including trailing spaces required by star-pattern tasks.
- QA Control shows the coding problem title rather than the entire extracted description in its current-question box.

## Browser Assistant 2.9.39

- Coding review allows two correction cycles. Repair prompts include the required code schema and exact sample output lines and widths, preserving meaningful spaces and newlines.
- A malformed correction or a review verdict returned in place of code gets one regeneration. Corrected code must pass language, syntax, completeness, starter-interface and independent checks before it is returned.
- If all candidates still fail independent checks, the response identifies code verification rather than presenting the problem as an API/provider outage.

## Browser Assistant 2.9.38

- Coding batches select the question's navigation arrow instead of clicking a row or bookmark control. Unlabelled portal SVG arrows work with handlers on the icon or its wrapper.
- Chromium coverage checks automatic opening through links and both SVG handler layouts with the assistant panel closed.

## Browser Assistant 2.9.37

- Press Alt+J to start Reflective Journal from the journal page, the assessments list, or the separate panel.

## Browser Assistant 2.9.36

- Reflective Journal tries the backup Groq model before local Ollama. GPT-OSS requests use structured JSON and low reasoning effort to leave room for all five sections. The 80-word check still runs for every section.

## Browser Assistant 2.9.35

- Text answer verification requires agreement across the complete answer set. Unusable independent checks and partial agreement return a review result before selection or submission.
- Pseudocode answers go through independent verification using the complete supplied code. A matching code pattern alone no longer marks the answer verified.

## Browser Assistant 2.9.34

- Short-answer questions use an exact-value contract, including numeric and pointer literals. Verification retains case, signs, and required formatting.
- A deferred question gets one fresh solve when it returns during the same run. A second unsuccessful verification leaves it for review.
- Queue initialization checks use the supplied implementation to distinguish array indices and linked-node pointers.

## Browser Assistant 2.9.33

- Stack question reviews trace the supplied implementation, including loop bodies and conditions, two-stack transfers, capacity and underflow, monotonic comparisons, and complexity.
- When two complete checks agree that none of the displayed options fits the question, QA Control gives that specific reason for review.
- Includes the general drag-and-drop ordering improvements from v2.9.32.

## Browser Assistant 2.9.32

- The common ordering verifier accepts a complete independently ordered list of the displayed step texts and maps it back to the current row numbers.
- Clear JSON instructions and checks for missing, duplicate, conflicting, or unfamiliar steps improve verification across different ordering questions.
- The supplied next-greater-element example is also checked locally before the assistant moves the rows and submits.

## Browser Assistant 2.9.31

- Coding requests retain the complete description, examples, and starter interface. Local fallback reports when it cannot fit the full request.
- Coding review compares the reviewer's predicted outputs for clearly labeled examples with the displayed outputs and sends mismatches back for correction.
- Text Scan on a recognized coding page reads the problem and current editor directly.

## Browser Assistant 2.9.30

- Linked groups containing checkbox questions now verify and apply all correct choices before submitting the group.
- Includes v2.9.29's local verification for the reported linked-list stack push and pop questions.

## Browser Assistant 2.9.29

- Checkbox answers require verification of the full set of choices. The assistant leaves a question for review when it cannot verify that set.
- Linked-list stack push and pop questions matching the practice examples are checked locally.

## Browser Assistant 2.9.28

- QA Control moves CCBP practice rows using the portal's drag handles. The temporary drag preview is excluded from the row count, and the full displayed order is checked before submission.

## Browser Assistant 2.9.27

- Maintenance release: added regression coverage for the journal-ready QA Control panel path. The panel opens only when the detected journal matches, and an already-open panel is reused.

## Browser Assistant 2.9.26

- QA Control verifies linked-list stack pop ordering before dragging. It checks for an empty stack, saves the old top, advances top, and deletes the saved node.

## Browser Assistant 2.9.25

- QA Control can now move practice rows whose drag handle must be pressed to enable dragging. The full displayed order is verified before Submit.

## Browser Assistant 2.9.24

- The practice drag adapter targets the upper or lower half of the destination row according to the move direction.
- When a drag does not take effect, the panel shows the verified order using the current row numbers.

## Browser Assistant 2.9.23

- Linked-list stack push exercises use a local dependency check to order the displayed steps.
- The drag adapter finds the current row after the practice page repaints its controls. The final order is checked before submission.

## Browser Assistant 2.9.22

- In AUTO mode, Vision Scan summarizes the visible requirements on readable assignment overview pages. Questions still use the answer verification flow.
- The ReLU tensor-parallelism question is checked locally. ReLU operates on each activation independently, so each shard can apply it to its own activations.

## Browser Assistant 2.9.21

- The interface is transparent and monochrome: every surface lost its fill, gradient, blur, shadow and colour, so the page shows through and borders, type and spacing carry the structure.
- The panel reads the page behind it and switches between black text on light pages and white text on dark pages.
- Correct answers are highlighted in green, with a lighter green on dark pages.
- Panel shortcuts are now Control + Shift (⌃⇧O/X/S/M) and also work as Chrome commands; reassign them at `chrome://extensions/shortcuts`.

## Browser Assistant 2.9.20

- Alt+A can start a waiting run on the CCBP classroom quiz lobby. The extension waits for the instructor and continues when the first question appears.

## Browser Assistant 2.9.19

- Foundation of Data Science is available for Reflective Journal, with all ten modules from the supplied syllabus and a manual subject option.

## Browser Assistant 2.9.18

- QA Control recognizes Reflective Journal pages on www.sidus.net. The launcher opens the portal on that address.

## Browser Assistant 2.9.17

- Aurora Journal now uses sidus.net for the launcher, shortcuts, and countdown.
- Stack empty() ordering is solved locally from the displayed steps. Other ordering questions are cross-checked with different step numbering, and the resulting sequence is mapped back to the page.

## Browser Assistant 2.9.16

- The Docker image includes the backend launcher required by its startup command.

## Browser Assistant 2.9.15

- Alt+A starts supported automation directly, including Aurora Reflective Journal. When there is one identifiable ongoing journal, the shortcut opens it from Assessments with the floating panel closed.

## Browser Assistant 2.9.14

- Alt+A starts Batch Coding directly on the CCBP Coding Problem Set and leaves a closed floating panel closed.

## Browser Assistant 2.9.13

- On the CCBP course instructions page, Alt+A uses the visible Start Practice button and continues when the questions load. The shortcut does not open a confirmation dialog or the floating panel.

## Browser Assistant 2.9.12

- Alt+A starts MCQ automation directly on CCBP practice and practice review pages. The shortcut leaves the panel closed if it was closed.

## Browser Assistant 2.9.11

- A Chrome extension loaded from the local workspace automatically reloads after a completed build. Active runs finish first, and the webpage stays open.
- The panel displays its loaded build in the header and identifies a different running backend version.
- Drag-and-drop shows a backend restart message when the running server predates ordering verification.
- Starting the local backend with the existing Python command now watches completed builds. It keeps the terminal open and drains active requests before restarting the server worker.
- Pseudocode questions on review routes use the full snippet. Recognized linked-list constructor, merge-branch, and loop-count questions are checked against the code locally.

## Browser Assistant 2.9.10

- The six-step sorted linked-list merge exercise uses a local rule and maps each step to its displayed number.
- Other ordering exercises retry a disagreement and verify that the result contains each displayed step once.
- Restart the backend after updating to enable the new ordering verification.

## Browser Assistant 2.9.9

- Phrase sets are detected when the portal renders directions separately and puts keywords in individual inline elements.
- MCQ solving uses the visible prompt associated with the current options and excludes unrelated coding question wrappers.
- Big-O answers match their displayed options when only backticks or operator spacing differ.

## Browser Assistant 2.9.8

- Continue through numbered reading comprehension, person matching, and sentence gaps with one Submit per passage.
- Fill sentence transformations after verifying the answer uses two to five words and includes the given word.
- Restart the matching backend after updating the extension to enable phrase verification.

## Browser Assistant 2.9.7

- Reading sets with one-word text boxes now continue in the same run as multiple-choice reading sets.
- The extension verifies each word using the shared passage and checks every field before clicking Submit.
- Update and restart the backend along with the extension to enable one-word verification.

## Browser Assistant 2.9.6

- Reading sets with a shared passage and Submit button now match each numbered blank to its own options.
- The extension verifies the complete set before selecting answers. It checks the selections together before submitting and waits for the next passage.
- Install the matching extension and backend versions together to enable linked-answer verification.

## Browser Assistant 2.9.5

- Text scans accept a primary answer when independent verification returns unparseable responses. Linked reading sets in 2.9.6 require agreement on each blank.

## Browser Assistant 2.9.4

- **Alt+A direct automation:** starts, pauses, and resumes the supported run without changing the visibility, position, size, or selected tab of the floating or separate panel. The shortcut is ignored while typing in inputs, textareas, and supported code editors.
- **Automation history:** records direct run type, page, timestamps, totals, completed count, failed count, and final status in a dedicated SQLite table. Scan history remains separate.
- **Linked blanks:** a reading passage or form containing multiple answer groups and one Submit button is handled as individual verified answers, then submitted only after every group has been selected.

## Browser Assistant 2.9.3

- The floating panel, popup, journal controls, countdown, and practice quiz use a layered glass theme with blue and teal lighting.
- Solid primary buttons, recessed fields, and visible keyboard focus make controls easier to distinguish.
- Text stays opaque across scan results, history, status messages, and disabled controls.

## Browser Assistant 2.9.2

- Text Scan reconnects when the backend starts after the page loads.
- The local practice quiz sends each option letter once so valid answers match their displayed options.
- Vision Scan includes illustrations inside recognized answer buttons.
- Concurrent Groq requests preserve their backup-key order.
- Missing journal files affect journal generation while other backend routes stay available.
- The Windows setup instructions use one Python environment for dependency installation and backend startup.

## Browser Assistant 2.9.1

## Separate panel edition

This local edition adds an optional browser window for the assistant controls, explicit tab binding, and viewport clamping when the floating panel changes size. See [Separate Panel Window](SEPARATE_PANEL.md) for setup and recording preview steps.

This rollback restores the Browser Assistant v2.8.26 implementation after the v2.9.0 release. Update the extension and backend together.

# Browser Assistant 2.8.26

- Remove the n8n WhatsApp journal reminder and its setup form. The upgrade clears previously saved webhook settings.

- Press **Alt+A** to start, pause or resume automation. The previous **Alt+Shift+A** remains supported, including when a code editor has focus.

- CCBP Online IDE automation opens `app.js` and pastes the reviewed solution in the editor. Grading starts only after the saved file matches the pasted code and passes a syntax check. If the editor blocks the paste or the save cannot be confirmed, the extension reports the issue for review.

- Add repository instructions for pushing, tagging, and verifying a GitHub Release for every completed update.

- Read rendered numeric matrix rows and verify RREF pivot-count choices locally, including matrices with zero rows. Update the Chrome extension and restart the local backend to use both changes.

- See other active journal countdowns while writing the current journal. The toolbar shows the soonest timer and the popup lists all active timers.

- View the last active journal's estimated time remaining at the bottom left of other websites where Chrome allows Browser Assistant to run.

- The draft screen can restore the last observed countdown after an immediate reload. A temporary zero while the portal clock loads leaves the saved countdown available.

- Pin Browser Assistant in Chrome to see the journal's approximate time remaining across tabs. Open the icon for the countdown in minutes and seconds.

- Show draft recovery instructions when Aurora displays its unsaved-draft notice. Refresh the countdown from the portal clock when it reappears.

- The Guidelines page restores the last observed countdown for that journal after a reload. Elsewhere on Aurora, QA Control displays the last journal countdown.

- View the last journal countdown in QA Control on Aurora's Assessments page.

- Keep the journal countdown available after a reload. Open the Browser Assistant toolbar popup from any tab to see the last journal's estimated time remaining.

- Removed Lab Report from the extension and local backend.
- Verify the supported Row Parallelism question using the input and weight dimensions.

- Single-choice Text Scan and QA Control compare answers using the displayed option list. One additional blind solve can resolve a disagreement when two answers identify the same choice.

- Text and Vision scans calculate supported 2×2 inverse and matrix multiplication dimension questions from complete page text. Automation can use the result when exactly one displayed option matches.

- A question that cannot be verified no longer ends the run. On supported CCBP practice pages, an available Skip control defers the question and automation continues. On pages without a supported Skip control, review and advance manually to resume the same run.
- The progress counter shows deferred questions separately from completed answers.

- Text and Vision verification recognize equivalent LaTeX and bracket notation for numeric matrices. A different sign, cell order, or option label still fails verification.
- An incomplete independent Text Scan verification gets one retry using the original question and options.

- Vision verification now checks the requested chart series, legend, and calculation. A malformed response or disagreement gets one extra independent solve, and results require two matching answers.
- Vision rate limits now show the provider cooldown. Short waits can retry while the same question remains open.
- Restart the backend after upgrading so the new verification logic takes effect.

- Install the compiled Chrome extension and local Python backend with `npm install browser-assistant`. See the [npm setup and upgrade instructions](https://github.com/JaswanthCodeHub/browser-assistant/blob/main/README.md#install-and-update-with-npm).
- Future GitHub release tags publish matching versions to npm after the release checks pass.

The extension and backend ZIPs with SHA-256 checksums are also available. Follow the [GitHub installation instructions](https://github.com/JaswanthCodeHub/browser-assistant/blob/main/README.md#install-from-github).

See the [changelog](https://github.com/JaswanthCodeHub/browser-assistant/blob/main/CHANGELOG.md) for earlier changes.
