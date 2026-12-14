# Local development worker prototype

This optional CLI is separate from the Browser Assistant backend, extension, QA/assessment automation and remote MCP. It supports bounded single-worker verification for two fixed harmless fixtures (`documentation` and `software`) without accepting arbitrary goals, writing repository files, or exposing public MCP tools.

From the repository root:

```powershell
.venv\Scripts\python.exe tools/dev_agent/coordinator.py
.venv\Scripts\python.exe tools/dev_agent/coordinator.py --execute --worker codex --fixture documentation --timeout 45
.venv\Scripts\python.exe tools/dev_agent/coordinator.py --execute --worker codex --fixture software --timeout 45
.venv\Scripts\python.exe -m unittest discover -s tools/dev_agent -p 'test_*.py' -v
```

Only `--execute` may start a worker. Runs execute strictly one worker at a time and forward only OS/saved-login discovery variables, never model API keys:

- **Codex CLI (`codex_cli`)**: uses official `codex exec --ignore-user-config --ignore-rules --ephemeral -s read-only --skip-git-repo-check --output-schema ... --json` inside an isolated empty workspace directory. Ignoring user config skips `$CODEX_HOME/config.toml` global MCP servers (including OmniMind) and plugins while retaining existing ChatGPT login authentication; JSONL output is also audited to reject any attempted MCP or tool execution (`isolation_violation`).
- **Antigravity CLI (`antigravity_cli`)**: uses official `agy -p`, JSON output, plan mode, deny rules for all tools, and disables paid-credit overflow (`useG1Credits: false`). Because installed `agy` 1.5.8 lacks a per-run flag to skip `~/.gemini/*/mcp_config.json`, preflight fails closed with `isolation_blocked` (`enabled_global_mcp`) whenever OmniMind lacks literal `"disabled": true`; it never weakens the guard or mutates global config automatically (reversible user option: `agy mcp disable omnimind`).
- **OpenCode & Claude Code**: preflight detects installed binaries and global MCP/API-key state read-only without launching models (`opencode auth list` uses an API key rather than subscription login, and `~/.config/opencode/opencode.jsonc` configures `omnimind` enabled globally; `claude` CLI is not installed on this host).
- **Bounded Continuity (`--allow-alternative-worker`)**: strictly opt-in, one worker at a time; never retries permission denials, policy refusals, or validation failures, and checks the second worker's own isolation blockers before any run.
- **Duplicate Execution & Transient Recovery (`--retry-transient`)**: an OS file lock under `.cache/dev-agent-checkpoints/active-worker.lock` rejects concurrent `--execute` runs (`duplicate_execution_blocked`); optional `--retry-transient` retries at most once on `network_unavailable` without retrying quota limits or refusals.

Process supervision bounds time/output, kills the process tree on timeout/cancellation, and uses a kill-on-close Windows Job Object to contain descendants. A gated launcher starts the external CLI only after the job has been assigned successfully. It checks the JSON envelope, denial/quota errors and independently derived fixture results. Raw worker diagnostics, account/session identifiers and unvalidated model output are not printed. There is no automatic retry or failover. Preflight also detects existing Codex and OpenCode executable candidates in their normal installation locations; detection is not an authentication or execution claim.

The optional `--checkpoint` flag requires `--execute` and writes only a bounded fixture status, input hash and independently checked result, if verified, beneath the repository's ignored cache. The tests use ordinary disposable subprocesses, not paid inference. Their success does not certify model execution or subscription entitlement. No Codex or OpenCode adapter is enabled merely because an executable or saved login was discovered.

Official interface: https://antigravity.google/docs/cli/headless/ ; permissions: https://antigravity.google/docs/permissions/ . Installed CLI versions and supported account features must be checked before using other tasks.
