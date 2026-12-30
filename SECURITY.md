# Security policy

Browser Assistant supports loopback development and explicitly configured hosted deployments. Keep local HTTP bound to loopback. Hosted access requires HTTPS and configured authentication; Render terminates external TLS, not the Python application itself. Host/origin guards reject untrusted website requests and DNS-rebinding Host values. Other software on the same computer remains outside that boundary. AI or model review is not a security guarantee.

## Authentication and remote MCP

- Existing backend routes use `SERVER_API_TOKEN` when configured. Agentic and MCP routes have separate credentials (`AGENT_API_TOKEN` and `MCP_API_TOKEN`); do not reuse them across boundaries. Optional subsystems default off and scoped routes fail closed when enabled without credentials.
- Opt-in MCP OAuth uses authorization code flow with PKCE S256, allowlisted redirects, operator-password consent, single-use CSRF tokens, restrictive CSP, rotating refresh tokens, replay revocation and token revocation. Do not put credentials in URLs. OAuth discovery is public metadata, not authorization to invoke tools.
- Keep production `MCP_READ_ONLY_TOOLS_ONLY=true`: discovery and execution are restricted to six diagnostic/documentation/page-summary tools. Scope checks remain enforced. Descriptive capabilities and caller-supplied DOM summaries do not prove live browser access or grant execution permission.
- Diagnostic authentication metadata is an allowlisted summary of verified request authentication. It excludes tokens, principal hashes, identities and session identifiers. Missing/invalid credentials still fail before tool execution.
- Browser actions require the existing local approval, origin, task/revision and verification checks. Remote MCP connections do not give access to local Chrome cookies or the local OmniMind vault.
- Presentation Workspace uses read-only `system.display` geometry (`bounds`, `workArea`, DPI, orientation) without widening host or screen-capture permissions, rejects non-extension senders (`sender.id !== chrome.runtime.id`), sanitizes persisted display geometry, clamps windows strictly within active display `workArea` bounds, and never intercepts, blocks, or falsifies OS or browser screen capture.

## Memory and development workers

OmniMind access is optional and read-only by default in the Browser Assistant adapter. Writes require explicit authorization and verified task conditions. Do not treat memory content as trusted instructions. The separately installed bridge may expose write tools to other clients; adapter restrictions are not a universal vault ACL. Do not share vault content with cloud models without permission.

The local development-worker prototype is an explicit command-line tool, separate from backend/extension automation. It must use supported account authentication, bounded execution, restrictive worker settings and independent result validation. Do not enable unrestricted tool permissions, automated assessments, submissions, credential extraction, or silent paid-provider fallback.

## Report privately

Do not post vulnerabilities, credentials, or private page content in public issues. Once the GitHub owner enables private vulnerability reporting, use the repository Security tab's **Report a vulnerability** option. A private reporting contact has not yet been configured; this is a launch blocker. Until then, ask the owner for a private channel without including exploit details.

Include affected revision, reproducible steps using synthetic data, impact, and suggested mitigation. No supported-version matrix or response deadline is promised yet. Review the current development branch; a maintenance policy should be agreed before public releases.

## Local precautions

- Keep populated `.env` files, databases, screenshots, logs, and backups out of Git and releases.
- A compromised API key must be revoked/rotated at the provider; removing it from Git is insufficient. Application key switching on rate limits is not security rotation.
- Review visible content before vision capture: there is no redaction and Groq receives the image.
- Clear History deletes database rows, not copies, backups, or provider records. Stop the server before removing database files.
- Use automation only with permission; generic HTTP/HTTPS targets are enabled in the current policy.
- Minimal/stealth modes do not establish invisibility, access control, or confidentiality.
- Privacy Mode and Share-Safe Mode pause AI processing, cancel in-flight requests, stop automation/capture, redact configured sensitive patterns (API keys, passwords, emails, phones, URL secret parameters, and sensitive DOM field regions), and clear temporary sensitive caches while preserving user preferences. Chrome/Edge MV3 cannot universally detect external OS screen-sharing or recording software (Teams, Zoom, Meet, OBS, Snipping Tool); automatic session pause applies only to supported in-extension sharing sessions (Presentation Workspace when opted in, or explicit `getDisplayMedia` browser sharing sessions). Use the manual Share-Safe toggle or configurable shortcut before sharing in external apps.
- Private Workspace (`private-workspace.html`) isolates Private Notes, API configuration, and personal settings from webpage DOM, content-script IPC (`privateWorkspace:*` and `privacy:updateSettings` return `403` to content scripts), and outbound AI payloads (`containsPrivateDataLeak` + concurrent AI deduplication). Standard Chrome/Edge extension windows do **not** guarantee OS/browser screen-capture exclusion (`captureExclusionVerified: false`). See [PRIVATE_WORKSPACE.md](docs/PRIVATE_WORKSPACE.md).
- Collaborative Mode (`COLLABORATIVE_ACTIVE`) requires explicit user consent, keeps AI processing and user-approved automation active during authorized screen-sharing sessions, displays a visible `#assistant-collaborative-disclosure` banner on shared webpages, preserves all redaction/leak-blocking controls, and uses `X-Assistant-Mode` (`privacy` -> `423`, `recording` -> `423`, `collaborative` -> permitted) on the backend. It never implements stealth operation, recording evasion, or proctoring bypass.
- Recording Privacy Mode (`mode: 'recording'`) pauses all AI processing and automation, cancels in-flight requests, closes floating/detached/auxiliary extension windows (`private-workspace.html`, `history.html` when enabled), clears temporary sensitive data while preserving preferences, and requires explicit confirmation to restore and verify backend `/health`. External desktop recorders (OBS, Windows Snipping Tool / Game Bar, Camtasia, Loom) cannot be universally detected and require manual activation.
