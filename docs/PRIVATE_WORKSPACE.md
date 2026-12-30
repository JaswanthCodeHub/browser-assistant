# Private Workspace & Share-Safe Architecture

Browser Assistant separates user-facing webpage interaction (**Shared Workspace**) from personal settings, API credentials, and private notes (**Private Workspace**).

## 1. Workspace Separation

| Aspect | Shared Workspace | Private Workspace |
| --- | --- | --- |
| Surface | Active webpage tab (and optional floating/presentation panel) | Dedicated extension window (`private-workspace.html`) |
| Stored data | Webpage DOM & ephemeral scan state (cleared on Privacy / Share-Safe) | `assistantPrivateNotes`, backend URL/token, Agentic settings/token, coding preferences, Privacy Settings |
| Webpage JS access | Webpage only sees its own DOM | Inaccessible to webpage main-world JS, DOM, `localStorage`, `sessionStorage`, and AI payloads |
| Message boundary | `sender.tab` on `http(s)` | Strictly `sender.id === chrome.runtime.id && sender.url.startsWith(chrome.runtime.getURL(''))` |
| Window session state | N/A | `chrome.storage.session` (`TRUSTED_CONTEXTS` only) |

Additional isolation protections enforced in `extension/src/background.ts`:
- Every `privateWorkspace:*` message rejects content scripts with HTTP `403`.
- Every `privacy:updateSettings` message rejects content scripts (settings may only be changed from extension pages).
- Outbound AI requests (`/solve`, `/solve-vision`, `/ask`, `/journal`) run `containsPrivateDataLeak()` to block accidental transmission of configured API tokens or Private Workspace note contents (`>= 24` chars).
- Active AI requests carry an in-memory deduplication key (`computeAiDedupeKey`), rejecting concurrent identical requests with HTTP `409 duplicate_request_prevented`.

## 2. Share-Safe Mode Lifecycle

When a supported sharing session begins (`getDisplayMedia` via **Share Window / Tab (Safe)**, or opt-in **Presentation Workspace** start when `autoPauseOnPresentationStart` is enabled):
1. Transitions serially: `NORMAL -> PRIVACY_ACTIVATED -> STOPPING_AI -> CANCELLING_AUTOMATION -> CLEARING_DATA -> WAITING_FOR_USER_AUTH`.
2. Aborts all in-flight AI/Agentic requests (`AbortController.abort()`) without triggering transient retries.
3. Stops active automation, journal runs, and Agentic V3 monitors; closes the active floating panel and detached panel window.
4. Discards pending/in-flight screenshot captures and clears temporary sensitive caches (`assistantAskMemory`, `assistantLastGeneratedCode`, `assistantBackendSolutionsByKey`, `assistantRememberedBackendQuestions`, and tab `sessionStorage` resume keys).
5. Records non-sensitive metadata only (kind, route path, origin, tab ID, timestamp, dedupe key — never prompts, screenshots, keys, emails, phones, or notes) in `assistantInterruptedTasks`.

## 3. Restore & Non-Duplicate Recovery

When sharing ends:
- The assistant remains safely paused in `WAITING_FOR_USER_AUTH` until the user explicitly clicks **End Sharing & Restore** / **Restore Assistant** (or presses their configured toggle shortcut).
- Saved settings, API configuration, and Private Workspace notes are preserved intact.
- Restoring returns the assistant interface to `NORMAL` **without** auto-restarting any cancelled request or automation run.
- Interrupted tasks appear in **Interrupted Tasks & Safe Recovery** inside the Private Workspace window with idempotent **Recover tab** (focuses original tab and marks task `recovered`, preventing duplicate recovery) and **Dismiss** controls.

## 4. Collaborative Mode (Independent from Privacy Lock)

When the user explicitly consents to **Collaborative Mode** (`COLLABORATIVE_ACTIVE`), Browser Assistant keeps AI processing, backend connectivity, and user-approved automation available during authorized screen-sharing sessions:
- Never inherits Privacy Mode shutdown, temp-data wipe, or sidebar closing.
- Displays a visible `#assistant-collaborative-disclosure` banner on shared webpages and a live 6-row status panel in both the popup and Private Workspace.
- Supports independent controls (`Pause/Resume AI Processing`, `Stop/Enable Automation`, multi-session `Add/Stop Browser Share`, and `End Collaborative Session`).
- Keeps credential/PII redaction, Private Notes isolation, and outbound leak blocking fully active.

## 5. Honest Platform Limitations

- **No OS/browser capture exclusion**: Standard Chrome/Edge MV3 windows cannot guarantee exclusion from OS or browser screen capture. `captureExclusionVerified` is always `false` and disclosed inside the UI. Share only the intended tab or window.
- **External desktop apps**: Chrome/Edge MV3 provides no universal API to detect third-party screen sharing or recording (Microsoft Teams, Zoom, Google Meet, OBS Studio, Windows Snipping Tool). Activate Share-Safe Mode manually or via shortcut before sharing externally.
- **MV3 `chrome.storage.local` boundary**: Extension-origin `chrome.storage.local` is strictly inaccessible to webpage main-world JS, but is technically readable by the extension's own isolated-world content scripts; therefore Private Workspace additionally blocks all `privateWorkspace:*` IPC from content scripts and enforces outbound leak checks before AI transport.
- **No prohibited behavior**: No recording-API manipulation, capture interference, proctoring bypass, or hidden AI execution.
