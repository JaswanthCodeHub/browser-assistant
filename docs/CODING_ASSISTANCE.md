# Language-aware coding scans

Text Scan and Vision Scan now use the same read-only coding context. The context
contains the problem title and complete extracted statement (including any
constraints, examples and input/output sections), full starter/existing source,
language label/version/dialect, detection source/confidence, answer format, page
URL, scan ID and context fingerprint. No additional browser permissions or
dependencies are required. Existing configuration is used; no `.env` was created.

## Actual causes

- Vision Scan previously sent neither the active coding editor's language nor
  its full starter/interface. The backend language fallback was Python.
- A missed editor/description/language detection sent a general page-text request
  without editor metadata. Language detection recognized a limited alias set and
  discarded versions/dialects.
- Existing coding identity checked route/title/language, but did not bind a
  manual scan response to the exact editor source and problem text.
- Response validation overwrote the returned language field after syntax checks.
  It now rejects conflicting metadata before rendering, instead of relabeling it.

## Detection and behavior

Priority is the explicit per-scan override, selected language control, editor API
metadata, then distinctive starter syntax. Versions and SQL dialect labels remain
in prompts and headings. Missing/conflicting language evidence opens a small
language input; unsupported languages produce an actionable error. Overrides
expire with the scan, and a language different from the editor is disclosed.

Adapters read Monaco models, Ace sessions, CodeMirror 5 documents, CodeMirror 6
documents when its public EditorView API is exposed, code textareas,
contenteditable textboxes and explicitly marked starter-code blocks. Focus or
unique nearby Run/Submit controls disambiguate editors. Hidden, read-only and
extension-owned editors are excluded. Virtualized rendered lines are never
claimed to be the complete source. Embedded/restricted frames and inaccessible
APIs require the user to open the problem directly or provide readable source;
this change does not expand permissions or cross frame boundaries.

The frontend and backend validate the same bounded schema. Both provider routes,
the existing bounded correction and local Ollama fallback retain the contract.
Metadata, parser syntax, completeness and supported starter interfaces are checked.
The new scan contract also checks C++ parameter names exactly while retaining the
legacy API's historical ABI comparison. Post-review output is checked again.
Generated code is displayed with `Paste` and `Copy` controls so the user can copy it or paste it directly into an active CCBP IDE, Sandpack, or page editor; manual scans do not run or submit
it. Existing separately authorized QA automation remains separate.

The backend echoes the scan ID and fingerprint. The frontend rereads the problem,
language and full editor source before accepting the response. Navigation, edits,
language changes or an older scan ID reject the result. Named file blocks use
independent code-only Copy controls; the existing HTML/CSS/JavaScript project
contract continues to supply three files.

## Changed files

- `extension/src/coding-context.ts`: shared scan extraction/resolution/provenance.
- `extension/src/editor-bridge.ts`, `extension/src/background.ts`: read-only page
  API inspection through existing sender/frame checks.
- `extension/src/content.ts`, `extension/src/assistant.d.ts`: request wiring,
  current-context/response gates, language choice/override and file copy rendering.
- `server/coding_context.py`, `server/main.py`, `server/code_contract.py`: validated
  contracts, prompt/fallback preservation and output/interface checks.
- `extension/coding-context.test.cts`, `server/test_coding_context.py`,
  `scripts/test_coding_context_browser.cjs`: regression fixtures.
- Manifest, npm metadata, Docker/release allowlists, changelog and release notes:
  version 3.0.9 and inclusion of the new runtime modules.

## Sandpack and Backend Development projects

- Split-pane Sandpack workspaces (`.sp-wrapper`, `.sp-file-explorer`, `.sp-code-editor`), LeetCode description panes (`[data-track-load="description_content"]`, `#qd-content`), and CCBP `Open IDE` Node.js practice pages (`#codingQuestionInfoContainer` with `ccbp submit NJS...` or same-origin `.monaco-editor` IDE iframes) preserve read-only `.ace_editor` example blocks inside descriptions (stripping line-number gutters) and collect workspace file metadata (including `.html`/`.css`/`.txt` alongside JS/TS/JSON files) when available. When `Scan (Vision)` accompanies complete extracted coding context on a scrolled split-pane page, code review falls back to independent text review against the full extracted context instead of rejecting solely because part of the statement was scrolled offscreen.
- Multi-file Node.js, Express, SQLite, File System/Streams, and Mongoose MVC (`server.js`, `models/`, `controllers/`, `routes/`, `middlewares/`) questions use `answer_format: "multiple_files"` or `"full_program"` across both Text Scan and Vision Scan (deduplicating repeated `problem_text` inside `context_instructions`, preserving offscreen `SOURCE COMPLETENESS`, and using a `6144` token budget in Vision), normalize synthetic `app/` diagram prefixes to actual workspace-root paths when no `app/` directory exists, avoid false-positive `TODO` placeholder rejections on SQL table names like `todo`, require `bcrypt.compare`/`bcrypt.hash` for SQLite auth, keep relative sub-router paths + `roles.flat()` in RBAC, distinguish standalone `index.js` `fs`/stream scripts (no `module.exports`, even if `package.json` `"main"` is `"app.js"` or `"server.js"`) from Express `module.exports = app;` modules, apply `MONGODB_URL` + `require.main === module` + custom-ID vs `_id` lookup, `fs.stat`/`\bNode\b` matching, and SQLite `|| 0` aggregate / mixed trailing-slash conventions, validate per-file syntax (including `.tsx` and JS/TS spread/rest syntax), and render independent per-file copy cards in the panel cleanly (showing approach once per multi-file bundle).

## Verification and limits

Observed results and release status are recorded in
[CODING_ASSISTANCE_VERIFICATION.md](CODING_ASSISTANCE_VERIFICATION.md).

Parser/heuristic checks and mocked model reviews are not compilation or proof of
correctness. SQL dialects are preserved as generation requirements; the installed
SQL parser is generic. Structural starter validation covers C/C++, Python, Java,
JavaScript/TypeScript, C#, Go, Rust and PHP; other registered languages use parser
and prompt checks without equivalent structural interface coverage. No live
provider, real third-party coding site, real Monaco/CodeMirror installation or
hidden-test success is claimed. Generic arbitrary multi-file project extraction
is not available; named-file rendering supports the existing project contract.
