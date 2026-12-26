"""Opt-in full-stack test, isolated from local data by the appctx fixture."""

import socket
import subprocess
import threading
import time
from pathlib import Path

import uvicorn


def test_browser(appctx):
    frontend = Path(__file__).resolve().parents[2] / "app"
    appctx.main.FRONTEND_DIST = frontend / "dist"
    assert (appctx.main.FRONTEND_DIST / "index.html").is_file(), "Run npm run build first"
    appctx.main.tests.create(
        {"language": "python", "name": "Smoke", "input": "x=1", "expected": "x = 1"}
    )
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        url = f"http://127.0.0.1:{sock.getsockname()[1]}"
        server = uvicorn.Server(uvicorn.Config(appctx.main.app, log_level="warning"))
        worker = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
        worker.start()
        try:
            for _ in range(100):
                if server.started:
                    break
                time.sleep(0.05)
            assert server.started
            subprocess.run(["node", "e2e.mjs", url], cwd=frontend, check=True, timeout=90)
        finally:
            server.should_exit = True
            worker.join(timeout=10)
