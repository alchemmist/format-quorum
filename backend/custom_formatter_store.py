"""Persistence for user-defined (custom) formatters.

A custom formatter is a formatter the user created by uploading a binary — it's
not in the code-defined registry, so its *definition* (id, label, language, and
the built-in formatter whose run/config semantics it borrows) is stored here and
re-registered on startup. Its binaries (versions) and config live in the normal
versions/config stores, keyed by its id like any other formatter.

Stored as one JSON file on the config-history volume so definitions survive a
deploy (like shadow configs).
"""

from __future__ import annotations

import threading
from pathlib import Path

from persistence import atomic_write_json, read_registry


class CustomFormatterStore:
    def __init__(self, path: Path):
        self.path = Path(path)
        self._lock = threading.Lock()
        self._items: dict[str, dict] = {}
        self._load()

    def _load(self) -> None:
        items = read_registry(self.path, ("id", "label", "language", "base"))
        self._items = {item["id"]: item for item in items}

    def _save(self, items: dict[str, dict]) -> None:
        atomic_write_json(self.path, list(items.values()), trailing_newline=False)
        self._items = items

    def list(self) -> list[dict]:
        return list(self._items.values())

    def get(self, formatter_id: str) -> dict | None:
        return self._items.get(formatter_id)

    def upsert(self, formatter_id: str, label: str, language: str, base: str) -> dict:
        with self._lock:
            item = {"id": formatter_id, "label": label, "language": language, "base": base}
            self._save({**self._items, formatter_id: item})
            return item

    def delete(self, formatter_id: str) -> bool:
        with self._lock:
            if formatter_id not in self._items:
                return False
            self._save({k: v for k, v in self._items.items() if k != formatter_id})
            return True
