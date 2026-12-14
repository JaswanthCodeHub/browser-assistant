"""Windows-only atomic no-replace rename for the existing OmniMind bridge.

Called without a shell. Both paths must identify sibling temporary/final files;
no copy, delete-before-rename, cross-volume move, or overwrite fallback exists.
"""
import os
from pathlib import Path
import stat
import sys


def move_exclusive(source: str, destination: str) -> None:
    if sys.platform != "win32":
        raise RuntimeError("Windows rename semantics required")
    src, dst = Path(source), Path(destination)
    if not src.is_absolute() or not dst.is_absolute():
        raise ValueError("Absolute paths required")
    if src.parent.resolve(strict=True) != dst.parent.resolve(strict=True):
        raise ValueError("Source and destination must be siblings")
    if not src.name.startswith(dst.name + ".") or not src.name.endswith(".tmp"):
        raise ValueError("Unexpected temporary file name")
    if src.is_symlink() or not stat.S_ISREG(src.lstat().st_mode):
        raise ValueError("Regular temporary file required")
    # Windows os.rename uses MoveFileExW without MOVEFILE_REPLACE_EXISTING.
    # The same-directory move exposes complete bytes and fails if dst exists.
    os.rename(src, dst)


if __name__ == "__main__":
    try:
        if len(sys.argv) != 3:
            raise ValueError("Two file paths required")
        move_exclusive(*sys.argv[1:])
    except FileExistsError:
        sys.exit(17)
    except Exception:
        # Avoid leaking private file paths or contents through child stderr.
        sys.exit(1)
