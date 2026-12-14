# OmniMind v1 Windows compatibility

Browser Assistant reuses the configured existing OmniMind installation. On Windows, its optional stdio adapter starts a repository-owned wrapper that imports the installed v1.0.0 Brain and server. It never edits those installed files. Other OmniMind clients are unaffected. Unsupported bridge versions fail closed until reviewed.

The original bridge publishes exclusive captures using a hard link from a complete, fsynced sibling temporary file. Some Windows app-container filesystems reject hard links with EPERM. The wrapper first retains that operation; only EPERM/unsupported-link errors try a Windows-only Python helper using `os.rename` without replacement. Windows implements this as a no-replace move. Existing destinations still fail, and temporary files remain on the same directory/volume. No copy, delete-before-rename, overwrite flag, privilege elevation or shell fallback is used.

Normal nonexclusive workflow-projection updates keep the original rename behavior. The wrapper checks containment, rejects writes from a read-only Brain, fsyncs the file before publishing, and removes temporary files on failure. Browser Assistant's existing write authorization, privacy and deduplication checks remain required before any write tool is called.

Windows atomic-move tests use a disposable workspace directory because this host's app-container TEMP can reject even ordinary rename. The real installed bridge is also exercised by the existing integration tests against isolated test vaults, including save/deduplication, checkpoints, privacy, read-only rejection and cancellation. No test opens the live vault for writes. The shared vault and installed bridge are not updated by this change.

Run from the repository root with dotenv disabled and no model credentials:

```powershell
$env:BROWSER_ASSISTANT_DISABLE_DOTENV='1'
.venv\Scripts\python.exe -m unittest discover -s server -p 'test_omnimind_atomic_move.py' -v
.venv\Scripts\python.exe -m unittest discover -s server -p 'test_phase5b_omnimind.py' -v
```

The stdio adapter now uses ordinary subprocess pipes with bounded reader queues and a cross-event-loop lock. It no longer transfers asyncio subprocess transports between FastAPI portals or forcibly closes their private internals. Cancellation and shutdown terminate/reap the owned child and close its pipes. The real bridge's read-only mode opens an existing workflow database read-only and independently rejects mutation RPCs; it will not initialize a missing database or fall back to writable startup.

No claim is made that every virtual filesystem supports atomic rename or read-only SQLite WAL access. Unsupported filesystems return an unavailable/error result without silently weakening persistence semantics. The Windows Python 3.14 integration regression exercises cross-loop reuse and shutdown without the earlier closed-pipe warning.
