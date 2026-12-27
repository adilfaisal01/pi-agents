"""One atomic-file helper, so models.json and the state file cannot drift apart."""

from __future__ import annotations

import os
import tempfile
from pathlib import Path


def write_text_atomic(path: Path, text: str, *, copy_mode_from: Path | None = None) -> None:
    """Write ``text`` to ``path`` via a same-directory temp file and ``os.replace``.

    A reader either sees the old file or the new one, never a partial write. A
    symlinked destination is written through, so a dotfiles link stays a link.
    """
    destination = path.resolve() if path.is_symlink() else path
    destination.parent.mkdir(parents=True, exist_ok=True)
    handle, tmp_name = tempfile.mkstemp(prefix=destination.name + ".", dir=str(destination.parent))
    tmp = Path(tmp_name)
    try:
        with os.fdopen(handle, "w", encoding="utf-8") as stream:
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
        if copy_mode_from is not None and copy_mode_from.exists():
            os.chmod(tmp, copy_mode_from.stat().st_mode & 0o777)
        os.replace(tmp, destination)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise
    _fsync_directory(destination.parent)


def _fsync_directory(directory: Path) -> None:
    """Make the rename itself durable; best effort, unsupported on some filesystems."""
    try:
        handle = os.open(directory, os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(handle)
    except OSError:
        pass
    finally:
        os.close(handle)
