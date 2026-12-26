from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path


def atomic_write_text(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=path.parent,
            prefix=f".{path.name}.",
            delete=False,
        ) as handle:
            temp_path = Path(handle.name)
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp_path, path)
    finally:
        if temp_path is not None:
            temp_path.unlink(missing_ok=True)


def atomic_write_json(path: Path, value: object, *, trailing_newline: bool = True) -> None:
    content = json.dumps(value, indent=2, ensure_ascii=False)
    if trailing_newline:
        content += "\n"
    atomic_write_text(path, content)


class StorageError(RuntimeError):
    """An existing file cannot safely be read or replaced."""


class Conflict(RuntimeError):
    """The submitted change was based on an outdated snapshot."""


def read_json(path: Path, *, missing: object) -> object:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return missing
    except (OSError, ValueError) as exc:
        raise StorageError(f"Cannot read {path.name}; check storage or restore a backup") from exc


def read_registry(path: Path, fields: tuple[str, ...]) -> list[dict]:
    data = read_json(path, missing=[])
    if (
        not isinstance(data, list)
        or not all(
            isinstance(item, dict) and all(isinstance(item.get(k), str) for k in fields)
            for item in data
        )
        or len({item["id"] for item in data}) != len(data)
    ):
        raise StorageError(f"Invalid registry: {path.name}")
    return data
