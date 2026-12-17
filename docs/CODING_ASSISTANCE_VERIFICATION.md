# Coding assistance verification

Date: 17 December 2026. Local candidate: **3.0.9**.

| Check | Observed result |
| --- | --- |
| `npm test` (includes build/type checking) | 337 tests passed |
| Full backend unittest discovery | 334 tests passed before the final focused additions |
| Latest language/context/interface/vision regression suites | 68 tests passed |
| `server/test_clean.py` | 36 assertions passed |
| Development-worker regression suite | 20 tests passed |
| Chromium coding-context browser fixture | Passed: 18 Text/Vision language, override, stale-edit, uncertain-language and stale-response scenarios, plus named-file/code-only copy checks |
| Chromium manual-scan and vision-recovery fixtures | 5 browser tests passed across the combined run |
| Isolated HTTP smoke | Startup, text, 1/3/5-image vision, history persistence and origin guard passed; mocked AI, disposable database, backend 3.0.9 |
| Repository/release checks | Manifest/runtime references, version alignment, JS/Python syntax, documentation links and release inputs checked |
| npm package review | Dry-run file inventory reviewed; new context modules included |

Browser: Chromium **159.0.8154.107** on this Windows host. Browser fixtures used
real DOM/layout and scan/render functions with synthetic pages and mocked
backend/vision results. Editor API adapters were also exercised with isolated API
fixtures; no live third-party editor installation or paid provider was tested.
No compiler, generated-code execution or hidden tests were run.

Regression logs remain local under `output/coding-context-qa/` and are excluded
from the release allowlists. These include the complete backend run, latest
focused run, npm tests, browser checks, clean assertions and worker tests.

## Release status

Manifest, backend, MCP metadata, npm metadata, changelog and release notes use
3.0.9. The allowlisted archives are prepared locally under `dist/v3.0.9/` with
per-archive SHA-256 files and a release manifest. The archive tool validates input
paths, credential patterns, license preservation, ZIP integrity and referenced
extension assets. npm packaging is separately checked for its allowlisted files.

**Not committed, tagged, published or deployed.** This workspace began with
substantial unpublished 3.0.7/3.0.8 edits and unrelated reports/output. They were
preserved; no broad staging or commit was performed. Local Git cannot resolve
`github.com`; `gh auth status` also reports invalid CLI credentials. The connected
GitHub app can read this repository and reports push rights, but its available
tools do not expose the tag/release operations needed to complete the existing
release workflow. No remote branch or existing tag was changed and no published
3.0.9 Release/download link is claimed.

Before publication, isolate/review the intended release changes from the earlier
uncommitted work, restore a Git transport capable of pushing the tested commit
and matching tag, then verify the resulting Release workflow and downloaded
assets. Reload the extension and update its backend together to use the new
context/response contract; deployment was not performed in this task.
