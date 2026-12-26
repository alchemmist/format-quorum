"""Failure injection and cross-endpoint invariants from the e5bc3b1 audit."""

import json
from pathlib import Path

import pytest

import config_store
import custom_formatter_store
import persistence
import seed_volume
import shadow_store
import test_store
from conftest import binary_present


def test_failed_move_preserves_source(tmp_path, monkeypatch):
    store = test_store.TestStore(tmp_path)
    original = store.create({"language": "cpp"})

    def fail(_):
        raise OSError("disk full")

    monkeypatch.setattr(store, "_write", fail)
    with pytest.raises(OSError):
        store.update(original["id"], {"language": "python"})
    assert test_store.TestStore(tmp_path).list() == [original]


def test_move_recovers_after_interrupted_cleanup(tmp_path, monkeypatch):
    store = test_store.TestStore(tmp_path)
    original = store.create({"language": "cpp"})
    source = store._path("cpp", original["id"])
    unlink = Path.unlink

    def fail(self, *args, **kwargs):
        if self == source:
            raise PermissionError("interrupted")
        return unlink(self, *args, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(Path, "unlink", fail)
        with pytest.raises(PermissionError):
            store.update(original["id"], {"language": "python"})
    recovered = test_store.TestStore(tmp_path).list()
    assert len(recovered) == 1 and recovered[0]["language"] == "python"
    assert not source.exists()


@pytest.mark.parametrize(
    "bad",
    [
        "{",
        "null",
        "{}",
        '{"base":null,"versions":[]}',
        '{"base":"a","versions":[{"seq":2,"content":"b"}]}',
    ],
)
def test_bad_history_never_reseeded(tmp_path, bad):
    path = tmp_path / "cfg.json"
    store = config_store.ConfigStore(tmp_path)
    path.write_text(bad)
    with pytest.raises(persistence.StorageError):
        store.ensure_seeded("cfg", seed_text="reset")
    assert path.read_text() == bad


def test_corrupt_registry_cannot_be_overwritten(tmp_path):
    path = tmp_path / "registry.json"
    path.write_text("{")
    with pytest.raises(persistence.StorageError):
        shadow_store.ShadowStore(path).create("shadow-a", "1", "A")
    with pytest.raises(persistence.StorageError):
        custom_formatter_store.CustomFormatterStore(path)
    assert path.read_text() == "{"


def test_history_diff_without_newline(tmp_path):
    store = config_store.ConfigStore(tmp_path)
    store.ensure_seeded("key", seed_text="seed")
    diff = store.record("key", "other")["patch"]
    assert "-seed\n" in diff and "+other\n" in diff
    assert store.current("key") == "other"


def test_volume_restart_and_adoption(tmp_path):
    src, dst = tmp_path / "seed", tmp_path / "tests"
    (src / "cpp").mkdir(parents=True)
    (src / "cpp/a.json").write_text("{}")
    seed_volume.seed(dst, src)
    (dst / "cpp/a.json").unlink()
    seed_volume.seed(dst, src)
    assert not list(dst.glob("*/*.json"))
    (dst / ".initialized").unlink()
    (dst / "cpp/user.json").write_text("custom")
    seed_volume.seed(dst, src)
    assert [p.read_text() for p in dst.glob("*/*.json")] == ["custom"]


def test_interrupted_volume_seed_resumes(tmp_path, monkeypatch):
    src, dst = tmp_path / "seed", tmp_path / "tests"
    (src / "cpp").mkdir(parents=True)
    for name in ["a", "b"]:
        (src / f"cpp/{name}.json").write_text("{}")
    with monkeypatch.context() as mp:

        def stop(path, text):
            persistence.atomic_write_text(path, text)
            raise OSError("crash")

        mp.setattr(seed_volume, "atomic_write_text", stop)
        with pytest.raises(OSError):
            seed_volume.seed(dst, src)
    assert not (dst / ".initialized").exists()
    seed_volume.seed(dst, src)
    assert len(list(dst.glob("*/*.json"))) == 2


def test_idempotent_creation_and_stale_clients(appctx):
    c = appctx.client
    case = {"creation_id": "draft-test", "name": "initial"}
    original = c.post("/api/tests", json=case).json()
    url = "/api/tests/" + original["id"]
    patch = {"name": "saved", "revision": original["revision"]}
    updated = c.put(url, json=patch).json()
    assert c.post("/api/tests", json=case).json() == updated
    assert c.put(url, json=patch).json() == updated
    assert c.put(url, json={**patch, "name": "stale"}).status_code == 409
    assert c.delete(url + "?revision=1").status_code == 409
    assert c.get("/api/tests").json() == [updated]
    cfg = "/api/config/ruff"
    old = c.get(cfg).json()
    change = {"content": "line-length = 80", "expected_seq": old["head"]}
    assert c.put(cfg, json=change).status_code == 200
    assert c.put(cfg, json=change).json()["unchanged"]
    assert c.put(cfg, json={**change, "content": "other"}).status_code == 409
    assert c.get(cfg).json()["content"] == change["content"]


def test_corrupt_file_blocks_partial_results_and_reset(appctx):
    m, c = appctx.main, appctx.client
    row = m.tests.create({})
    m.tests._path("cpp", row["id"]).write_text("{")
    assert c.post("/api/tests/run", json={}).status_code == 503
    target = m.configs._hist_path(m._config_key("ruff"))
    target.write_text("{")
    m._init_configs()
    assert c.get("/api/config/ruff").status_code == 503
    assert c.get("/api/config/black").status_code == 200
    assert target.read_text() == "{"


def test_mixed_uses_same_published_config(appctx):
    if not binary_present("prettier"):
        pytest.skip("prettier not installed")
    c = appctx.client
    c.put("/api/config/prettier-js", json={"content": json.dumps({"semi": False})})
    c.post(
        "/api/tests",
        json={"language": "javascript", "input": "const x = 1;", "expected": "const x = 1"},
    )
    url = "/api/tests/run"
    mixed = c.post(url, json={}).json()["results"]
    assert mixed == c.post(url, json={"language": "javascript"}).json()["results"]
    assert mixed[0]["passed"]
    for body in [{"config": "x"}, {"version": "2.0.0"}]:
        assert c.post(url, json=body).status_code == 400


def test_snapshot_is_single_read_and_errors_are_visible(appctx, monkeypatch):
    m, c = appctx.main, appctx.client
    row = m.tests.create({"language": "python", "input": "x=1", "expected": "x = 1"})
    reads = iter([[row], [row]])
    monkeypatch.setattr(m.tests, "list", lambda: next(reads))
    impact = c.post("/api/tests/whatif", json={"formatter": "ruff", "config": "["}).json()
    assert impact["results"][0]["patched_error"]
    assert not impact["flips"]["now_fail"]
    matrix = c.post("/api/tests/matrix", json={"formatter": "ruff"}).json()
    result = matrix["tests"][0]
    assert result["expected"] == row["expected"]
    assert result["cells"][matrix["versions"][0]]["actual"].strip() == row["expected"]
    draft = {**row, "id": "draft-test"}
    for route in ["whatif", "matrix", "run"]:
        body = {"formatter": "ruff", "cases": [draft]}
        response = c.post(f"/api/tests/{route}", json=body).json()
        assert response.get("results", response.get("tests"))[0]["id"] == "draft-test"


def test_shadow_ownership_and_base_lifetime(appctx, install_version):
    c = appctx.client
    install_version("ruff", "0.1.1")
    shadow = {
        "id": "shadow-ruff",
        "formatter": "ruff",
        "base": "0.1.1",
        "content": "line-length = 80",
    }
    assert c.post("/api/shadow-configs", json=shadow).status_code == 200
    wrong = {**shadow, "formatter": "black", "base": appctx.default_version("black")}
    assert c.post("/api/shadow-configs", json=wrong).status_code == 409
    assert (
        c.post(
            "/api/format", json={"version": "shadow-ruff", "formatter": "black", "code": ""}
        ).status_code
        == 400
    )
    url = "/api/formatters/ruff/versions/0.1.1"
    assert c.delete(url).status_code == 409
    assert c.delete("/api/shadow-configs/shadow-ruff").status_code == 200
    assert c.delete(url).status_code == 200


def test_process_bounds_and_simultaneous_io(monkeypatch):
    import sys
    import formatters

    def invoke(program, code=""):
        return formatters._run([sys.executable, "-c", program], code)

    payload = "π" * 100000
    assert (
        invoke("import sys; sys.stderr.write('a'*100000); print(sys.stdin.read())", payload)
        == payload + "\n"
    )
    with pytest.raises(formatters.FormatError, match="Input exceeds"):
        invoke("pass", "a" * (2 * 1024 * 1024 + 1))
    with pytest.raises(formatters.FormatError, match="output exceeds"):
        invoke("print('a'*5000000)")
    monkeypatch.setattr(formatters, "FORMAT_TIMEOUT_SEC", 0.1)
    with pytest.raises(formatters.FormatError, match="timed out"):
        invoke("import time; time.sleep(3)")


def test_batch_stops_at_budget():
    import batches

    budget = batches.Budget()
    token = batches.current_budget.set(budget)
    try:
        with pytest.raises(batches.BatchLimit):
            batches.run_cases([{}] * 2001, lambda r: r)
        budget.cells = 2
        budget.cancelled.set()
        with pytest.raises(batches.BatchLimit, match="cancelled"):
            batches.run_cases([{}], lambda r: r)
    finally:
        batches.current_budget.reset(token)


def test_read_only_accepts_preview_but_not_publication(appctx):
    appctx.main.PUBLISH_ENABLED = False
    c = appctx.client
    assert not c.get("/api/formatters").json()["publishing_enabled"]
    assert c.post("/api/tests", json={"creation_id": "draft-test"}).status_code == 403
    assert c.put("/api/config/ruff", json={"content": "new"}).status_code == 403
    case = {"id": "draft-test", "language": "python", "input": "x=1", "expected": "x = 1"}
    body = {"formatter": "ruff", "cases": [case]}
    assert c.post("/api/tests/run", json=body).json()["results"][0]["passed"]
    assert c.get("/api/tests").json() == []
