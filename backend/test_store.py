"""Storage and execution for the formatting test suite.

Each test is a BEFORE/AFTER case stored as one JSON file under
``<base>/<language>/<id>.json`` so the suite is git-friendly. A run formats the
``input`` with the current config and compares against the author-written
``expected`` output. See docs/test-system-design.md.
"""

from __future__ import annotations

import threading
import re
import uuid
from datetime import datetime, timezone
from pathlib import Path

import formatter_registry as registry
from batches import run_cases
from formatters import FormatError, format_code
from persistence import atomic_write_json, Conflict, StorageError, read_json

# the code languages we accept, derived from the registered formatters
LANGUAGES = registry.languages()
_FIELDS = ("name", "language", "input", "expected", "muted", "note")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _normalize(text: str) -> str:
    """Compare leniently only on the trailing newline / line endings."""
    return text.replace("\r\n", "\n").rstrip("\n")


class TestStore:
    """One writer process (the container's uvicorn), concurrent request threads."""

    def __init__(self, base_dir: Path | str):
        self.base = Path(base_dir)
        self.base.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._pending = self.base / ".pending-move"

    def _path(self, language: str, test_id: str) -> Path:
        if language not in LANGUAGES or not re.fullmatch(r"[A-Za-z0-9_-]+", test_id):
            raise StorageError("Invalid test identity")
        return self.base / language / f"{test_id}.json"

    def _read(self, path: Path) -> dict | None:
        rec = read_json(path, missing=None)
        if rec is None and not path.exists():
            return None
        if (
            not isinstance(rec, dict)
            or rec.get("id") != path.stem
            or rec.get("language") != path.parent.name
            or not isinstance(rec.get("muted"), bool)
            or not isinstance(rec.get("revision", 0), int)
            or not all(isinstance(rec.get(k), str) for k in ("name", "input", "expected"))
        ):
            raise StorageError(f"Invalid test: {path.name}")
        return rec

    def _recover(self) -> None:
        # A committed destination wins. If the atomic write never happened the
        # old file remains authoritative. Always finish cleanup before another op.
        absent = object()
        move = read_json(self._pending, missing=absent)
        if move is absent:
            return
        if not isinstance(move, dict) or not all(
            isinstance(move.get(k), str) for k in ("from", "to", "id")
        ):
            raise StorageError("Invalid test move journal")
        src = self._path(move["from"], move["id"])
        dst = self._path(move["to"], move["id"])
        if src == dst:
            raise StorageError("Invalid test move journal")
        if self._read(dst) is not None:
            src.unlink(missing_ok=True)
        elif self._read(src) is None:
            raise StorageError("Missing source and destination of test move")
        self._pending.unlink()

    def list(self) -> list[dict]:
        with self._lock:
            self._recover()
            records = {}
            for lang in sorted(LANGUAGES):
                directory = self.base / lang
                try:
                    paths = list(directory.iterdir())
                except FileNotFoundError:
                    continue
                for path in paths:
                    if path.suffix != ".json":
                        continue
                    rec = self._read(path)
                    if rec is None or path.stem in records:
                        raise StorageError(f"Missing or duplicate test: {path.name}")
                    records[path.stem] = rec
            return sorted(records.values(), key=lambda r: (r["language"], r["name"], r["id"]))

    def get(self, test_id: str) -> dict | None:
        if not re.fullmatch(r"[A-Za-z0-9_-]+", test_id):
            return None
        with self._lock:
            self._recover()
            # Probe a bounded set of paths, never parse the whole suite by id.
            found = None
            for lang in LANGUAGES:
                path = self._path(lang, test_id)
                try:
                    path.stat()
                except FileNotFoundError:
                    continue
                if found is not None:
                    raise StorageError(f"Duplicate test: {test_id}")
                found = self._read(path)
            return found

    def _write(self, rec: dict) -> None:
        atomic_write_json(self._path(rec["language"], rec["id"]), rec)

    def create(self, data: dict) -> dict:
        language = data.get("language", "cpp")
        if language not in LANGUAGES:
            raise ValueError(f"invalid language: {language}")
        token = data.get("creation_id")
        test_id = (
            uuid.uuid5(uuid.NAMESPACE_URL, f"fq:test:{token}").hex
            if token
            else uuid.uuid4().hex[:12]
        )
        with self._lock:
            existing = self.get(test_id)
            if existing is not None:
                if not token:
                    raise Conflict("Test ID already exists")
                return existing
            rec = {
                "id": test_id,
                "revision": 1,
                "name": (data.get("name") or "untitled").strip(),
                "language": language,
                "input": data.get("input", ""),
                "expected": data.get("expected", ""),
                "muted": bool(data.get("muted", False)),
                "note": data.get("note", ""),
                "created_at": _now(),
            }
            self._write(rec)
            return rec

    def update(self, test_id: str, data: dict) -> dict | None:
        with self._lock:
            rec = self.get(test_id)
            if rec is None:
                return None
            old_language = rec["language"]
            changes = {key: data[key] for key in _FIELDS if data.get(key) is not None}
            if all(rec.get(key) == value for key, value in changes.items()):
                return rec
            revision = rec.get("revision", 0)
            if data.get("revision") not in (None, revision):
                raise Conflict("Test changed on the server; review before publishing")
            rec.update(changes, revision=revision + 1)
            if rec["language"] not in LANGUAGES:
                raise ValueError(f"invalid language: {rec['language']}")
            if rec["language"] != old_language:
                atomic_write_json(
                    self._pending, {"from": old_language, "to": rec["language"], "id": test_id}
                )
            self._write(rec)
            self._recover()
            return rec

    def delete(self, test_id: str, revision: int | None = None) -> bool:
        with self._lock:
            rec = self.get(test_id)
            if rec is None:
                return False
            if revision is not None and revision != rec.get("revision", 0):
                raise Conflict("Test changed on the server; review before deleting")
            self._path(rec["language"], test_id).unlink()
            return True


def run_test(
    rec: dict,
    formatter: str | None = None,
    binary: str | None = None,
    config: str | None = None,
) -> dict:
    """Format a test's input with `formatter` (default: the default formatter for
    the test's language) and compare to its expected output. `binary`/`config`
    are only applied when the formatter matches the test's language (so a clang
    binary/config never leaks into a python test on a mixed run)."""
    lang = rec["language"]
    fmt = registry.resolve(formatter) if formatter else registry.default_for_language(lang)
    error: str | None = None
    try:
        if fmt is None:
            raise FormatError(f"no formatter for language: {lang}")
        if fmt.language != lang:
            raise FormatError(f"formatter {fmt.id} does not support {lang}")
        actual = format_code(rec["input"], fmt.id, binary=binary, config=config)
    except FormatError as exc:
        actual = ""
        error = str(exc)

    passed = error is None and _normalize(actual) == _normalize(rec["expected"])
    if rec["muted"]:
        status = "muted"
    else:
        status = "pass" if passed else "fail"

    return {
        "id": rec["id"],
        "name": rec["name"],
        "language": rec["language"],
        "muted": rec["muted"],
        "note": rec.get("note", ""),
        "input": rec["input"],
        "expected": rec["expected"],
        "actual": actual,
        "passed": passed,
        "status": status,
        "error": error,
    }


def run_all(
    records: list[dict],
    formatter: str | None = None,
    binary: str | None = None,
    config: str | None = None,
    defaults: dict[str, tuple] | None = None,
) -> dict:
    def run(rec):
        if defaults is not None:
            return run_test(rec, *defaults[rec["language"]])
        return run_test(rec, formatter, binary, config)

    results = run_cases(records, run)
    summary = {
        "total": len(results),
        "passed": sum(1 for r in results if r["status"] == "pass"),
        "failed": sum(1 for r in results if r["status"] == "fail"),
        "muted": sum(1 for r in results if r["status"] == "muted"),
    }
    return {"results": results, "summary": summary}
