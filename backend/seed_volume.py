"""Initialize a tests volume once, even when users later delete every test."""

import hashlib
import os
from pathlib import Path

from persistence import atomic_write_json, atomic_write_text, read_json


def seed(target: Path, source: Path) -> None:
    target.mkdir(parents=True, exist_ok=True)
    done = target / ".initialized"
    pending = target / ".seeding"
    if done.exists():
        return
    if not pending.exists() and any(target.glob("*/*.json")):
        # Adopt existing pre-marker deployments without changing a single test.
        atomic_write_text(done, "adopted\n")
        return
    files = {
        str(p.relative_to(source)): p.read_text(encoding="utf-8") for p in source.glob("*/*.json")
    }
    if not files:
        raise RuntimeError("No baseline tests in image; refusing partial initialization")
    manifest = {k: hashlib.sha256(v.encode()).hexdigest() for k, v in files.items()}
    if pending.exists():
        if read_json(pending, missing=None) != manifest:
            raise RuntimeError(
                "Interrupted seed uses a different image; finish with original image"
            )
    else:
        atomic_write_json(pending, manifest)
    for key, text in files.items():
        dest = target / key
        if not dest.exists():
            atomic_write_text(dest, text)
        if dest.read_bytes() != text.encode():
            raise RuntimeError(f"Seed mismatch: {key}; existing data not overwritten")
    atomic_write_text(done, "seeded\n")
    pending.unlink()


if __name__ == "__main__":
    seed(Path(os.environ.get("TESTS_DIR", "/app/tests")), Path("/app/tests-seed"))
