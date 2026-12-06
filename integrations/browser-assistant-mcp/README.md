# Browser Assistant MCP prototype (not a release)

This is an optional, read-only **local stdio** MCP server for a compatible desktop MCP host, such as Codex. It is **not installed in Dot**, not a hosted MCP URL, and not a bridge to your Chrome profile. It does not change the existing Chrome extension, FastAPI routes, security middleware, history, or release versions. Do not route this prototype to a real exam, quiz portal, or restricted assessment.

## Architecture

- The MCP host interprets the goal and chooses a narrow tool. The fixture workflow reports plan, read, analyze, verify, and final status. Optional MCP progress events depend on the host.
- `read_practice` opens a headless Chromium instance with network requests blocked and reads one public-domain synthetic question. It does not attach to any existing tab or profile. There are no click, submit, message, delete, purchase, or arbitrary navigation tools.
- `backend_health` checks one configured Browser Assistant origin. The allowed origins are the repository's default localhost IPv4 endpoint and the owner's Render URL. It rejects redirects and makes at most three attempts on selected transient failures with a total deadline.
- `verify_practice` observes the same disposable browser session, tab, document, and full question text before and after the backend request. It demands backend agreement and compares the returned answer against the fixture answer key. A changed page, cancellation, missing evidence, or unexpected result stops the run without returning an answer.
- `analyze_practice_screenshot` accepts only bounded PNG/JPEG data URLs supplied by the MCP host for that fixture. It does not fetch an image URL, claim the pixels were captured from the current tab, or guarantee that the vision provider interpreted every pixel accurately. Do not put screenshots with personal data in this input. Image upload support depends on the host; this is a data-URL parameter, not an attachment picker.
- Private process environment supplies the existing backend bearer token. No credentials are returned, and failed response bodies are not surfaced. Do not expose the stdio process through a network wrapper. Model requests are off by default, serialized, and never automatically replayed; the existing backend may have its own provider retries. Cancellation stops this client, not necessarily work the provider has already accepted.

## 1. Run the no-cost smoke test

From the repository checkout on the feature branch, use Node.js 22.18+ and PowerShell:

```powershell
Set-Location integrations/browser-assistant-mcp
npm ci --ignore-scripts
npx playwright install chromium
npm test
npm run test:smoke
```

The smoke test requires localhost port 8000 to be free. It temporarily starts a mock backend, performs an MCP handshake, checks a rejected credential, opens disposable Chromium, and verifies the mock result. It closes the mock server and browser after the test. It neither calls Render nor makes model requests. On Linux you may need installed Playwright Chromium system libraries and working browser sandbox support. If Chromium is unavailable, run `npm run test:smoke -- --backend-only` to test MCP discovery and mock HTTP authentication without testing the browser.

## 2. Connect to Codex on the host that will run it

1. Confirm either the existing Render deployment or a local test instance has the existing `SERVER_API_TOKEN` configured. For safety, do not weaken the backend guard or send the token in chat. Use the deployment's private environment settings if it needs setup; do not create or restart a production service as part of the smoke test. Use a trusted single-user machine.
2. Add this to your **user** Codex config (not a committed project file), substituting the absolute path to `server.mjs` and escaping backslashes in double-quoted TOML strings or using single quotes as shown. The config forwards named environment variables; it contains no secret values.

```toml
[mcp_servers.browser_assistant]
command = "node"
args = ['C:\path\to\browser-assistant\integrations\browser-assistant-mcp\server.mjs']
env_vars = ["BROWSER_ASSISTANT_TOKEN", "BROWSER_ASSISTANT_ORIGIN", "BROWSER_ASSISTANT_ENABLE_ANALYSIS"]
```

3. Set the backend credential in the **same private PowerShell process** used to launch Codex. This example prompts without displaying the credential. The plaintext is available to child processes only as necessary to authenticate, not stored in the project config. Close the process or remove the variable when finished. An already-running GUI won't inherit this session's variables.

```powershell
$secret = Read-Host 'Browser Assistant backend token' -AsSecureString
$env:BROWSER_ASSISTANT_TOKEN = [System.Net.NetworkCredential]::new('', $secret).Password
$env:BROWSER_ASSISTANT_ORIGIN = 'https://browser-assistant.onrender.com'
codex
# After exiting Codex:
Remove-Item Env:BROWSER_ASSISTANT_TOKEN -ErrorAction SilentlyContinue
Remove-Variable secret
```

4. Ask for `backend_health` and `read_practice`. If both succeed, explicitly opt into provider calls by setting `$env:BROWSER_ASSISTANT_ENABLE_ANALYSIS = '1'` before starting Codex. Run the verification prompt below. A stopped result is not a successful integration test. Set the variable back to `0` or unset it when done.

## Example prompts

- “Use Browser Assistant to check backend health and read the offline practice question. Do not call analysis or submit anything.”
- “Verify exactly one synthetic practice answer. Stop on authentication failure, stale evidence, or disagreement. Report exactly which steps passed, and don’t submit.”
- “Analyze this non-sensitive screenshot from the synthetic fixture using the screenshot tool. Return only a verified answer; stop if the evidence is insufficient.”

## Dot and laptop-off status

This branch does not provide a Dot installer, a cloud browser profile, or a remote MCP deployment. Registering stdio in Codex does not register it in Dot. ChatGPT's custom MCP eligibility is plan-dependent; [OpenAI's eligibility and connection guide](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) lists Pro read/fetch and eligible workspace plans, not personal Plus for direct custom server connection. If such a connection becomes available, use a separately authenticated HTTPS MCP service with scoped OAuth access and retest as that client. Do not repurpose the project's broad REST API token as a public MCP credential.

The Render backend can run independently of the laptop **if hosted and healthy**, but a stdio client, browser process, and any local Ollama still need a running host. The prototype has not been tested with the laptop powered off. It never assumes access to your existing Chrome tabs. On a free Render service, idle spin-down and shared usage limits can affect availability; [Render's free service docs](https://render.com/docs/free) describe the limits. Health and offline fixture browsing invoke no model. Opted-in verification or screenshots can consume model quota or incur provider fees. No live spend or deployment plan was verified.

## Release gate

Run the checks and archive validation in [CONTRIBUTING.md](../../CONTRIBUTING.md), review dependencies and lockfile, and verify supported user entry points before promoting this experiment. Run the real MCP smoke and authenticated staging verification before calling it complete. No main merge, version bump, tag, release, or Render change is part of this branch.
