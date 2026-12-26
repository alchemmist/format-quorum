"""Smoke-test a fresh container (not a shared instance) over its loopback API.

Usage: docker run --rm -i --network none IMAGE python - < scripts/check_image.py
"""

import json
from pathlib import Path
import subprocess
import time
import urllib.request


# Open style goals, not application errors. New failures are never masked by
# improvements to another example, unlike a threshold on the failure count.
KNOWN = {"b75e561abb3b", "ca23e6c31c02", "b76a98ae4323"}


def api(path, body=None):
    req = urllib.request.Request(
        "http://127.0.0.1:3000/api/" + path,
        data=None if body is None else json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=150) as response:
        return json.load(response)


def check():
    assert Path("/app/tests/.initialized").exists()
    expected = {p.stem for p in Path("/app/tests-seed").glob("*/*.json")}
    assert expected and {t["id"] for t in api("tests")} == expected
    start = time.monotonic()
    run = api("tests/run", {})
    print(run["summary"], f"{time.monotonic() - start:.2f}s", flush=True)
    results = run["results"]
    assert {r["id"] for r in results} == expected
    errors = [(r["name"], r["error"]) for r in results if r["error"]]
    assert not errors, errors
    unexpected = [r["name"] for r in results if r["status"] == "fail" and r["id"] not in KNOWN]
    assert not unexpected, unexpected


if __name__ == "__main__":
    assert not Path("/app/.venv").exists()
    assert not Path("/app/config_history").exists()
    assert not Path("/app/clang_versions").exists()
    server = subprocess.Popen(["/app/entrypoint.sh"])
    try:
        for _ in range(120):
            if server.poll() is not None:
                raise RuntimeError("Container exited before ready")
            try:
                api("formatters")
                break
            except OSError:
                time.sleep(0.5)
        else:
            raise TimeoutError("No response from app")
        check()
    finally:
        server.terminate()
        server.wait(timeout=30)
