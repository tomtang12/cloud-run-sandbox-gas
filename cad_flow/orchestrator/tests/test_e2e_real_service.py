"""End to end: Prefect flow -> the real cad-flow HTTP server (node src/server.mjs) -> file:// actor store.

The review step is sent to a SECOND server process sharing only the store, like two Cloud Run instances sharing a
GCS bucket: the paused XState snapshot written by instance 1 is resumed by instance 2.
"""
from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import time
from pathlib import Path

import httpx
import pytest

from orchestrator import cad_flows

CAD = Path(__file__).resolve().parents[2]
FIX = CAD / "test" / "fixtures"
NODE = shutil.which("node")
pytestmark = pytest.mark.skipif(not NODE or not (CAD / "node_modules").exists(), reason="node + npm ci required")


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def start_server(store_dir: Path) -> tuple[subprocess.Popen, str]:
    port = free_port()
    env = {**os.environ, "PORT": str(port), "STORE_URL": store_dir.resolve().as_uri(), "AUTH_MODE": "none"}
    p = subprocess.Popen([NODE, "src/server.mjs"], cwd=str(CAD), env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    url = f"http://127.0.0.1:{port}"
    for _ in range(100):
        try:
            if httpx.get(f"{url}/healthz", timeout=1).status_code == 200:
                return p, url
        except httpx.TransportError:
            time.sleep(0.2)
    p.kill()
    raise RuntimeError("server did not start")


@pytest.fixture()
def two_instances(tmp_path, monkeypatch):
    monkeypatch.setattr(cad_flows, "CLIENT_FACTORY", None)
    store = tmp_path / "store"
    store.mkdir()
    procs = [start_server(store), start_server(store)]
    yield store, [u for _, u in procs], procs
    for p, _ in procs:
        p.terminate()
        p.wait(timeout=10)


def test_prefect_batch_against_real_service_then_review_on_other_instance(tmp_path, two_instances):
    store, (url1, url2), _ = two_instances
    inbox = tmp_path / "inbox"
    (inbox / "drawings").mkdir(parents=True)
    for f in ["K1.dxf", "K11.dxf", "H12.dxf", "K1.dwg"]:
        shutil.copy(FIX / f, inbox / "drawings" / f)
    jobs = {
        "E2E-K1": ("drawings/K1.dxf", 0.707),
        "E2E-K11": ("drawings/K11.dxf", 0.424),
        "E2E-H12": ("drawings/H12.dxf", None),
        "E2E-K1-DWG": ("drawings/K1.dwg", 0.707),
    }
    for jid, (src, kgpm) in jobs.items():
        job = {"jobId": jid, "material": "AL6063-T5", "length": 1000, "sources": {"section": src}}
        if kgpm:
            job["declared"] = {"kgPerM": kgpm}
        (inbox / f"{jid}.json").write_text(json.dumps(job), encoding="utf-8")

    report = cad_flows.cad_import_batch(str(inbox), url1, report_file=str(tmp_path / "report.json"), company="acme")
    by = {r["jobId"]: r for r in report["results"]}
    assert by["E2E-K1"]["status"] == "done" and by["E2E-K1"]["verdict"] == "pass"
    assert by["E2E-K11"]["status"] == "awaitingReview"
    assert by["E2E-K11"]["findings"] == {"section": ["V_CAVITY_ZERO_WALL"]}
    assert by["E2E-H12"]["http"] == 422 and by["E2E-H12"]["error"]["code"] == "E_UNKNOWN_DWG_PATTERN"
    dwg = by["E2E-K1-DWG"]
    if os.environ.get("CADCRAFT_PKG"):
        assert dwg["status"] == "done" and dwg["verdict"] == "pass"
    else:
        assert dwg["http"] == 422 and dwg["error"]["code"] == "E_CONVERTER_MISSING"

    co = store / "companies" / "acme"
    snap = co / "jobs" / "E2E-K11" / "snapshot.json"
    assert snap.exists(), "paused XState snapshot persisted in the store"

    # second instance resumes the snapshot written by the first
    r = cad_flows.cad_review("E2E-K11", url2, "APPROVE", note="zero-thickness divider is a drafting line", company="acme")
    assert r["http"] == 200 and r["status"] == "done"
    assert r["review"]["by"] == "dev@local"  # AUTH_MODE=none; on Cloud Run this is the ID token's email
    assert not snap.exists()
    files = sorted(p.name for p in (co / "jobs" / "E2E-K11" / "artifacts").iterdir())
    assert files == ["section.jscad.js", "section.projection.svg", "section.verify.json", "summary.json"]
    state = json.loads((co / "jobs" / "E2E-K11" / "state.json").read_text(encoding="utf-8"))
    assert [h["state"] for h in state["history"]] == ["processing", "assembling", "awaitingReview", "persisting", "done"]
    assert (co / "library" / "parts" / "K11.json").exists()
    assert not (store / "companies" / "beta").exists(), "nothing leaks into another company"

    # resubmitting the finished batch is idempotent: cached results, no new runs
    again = cad_flows.cad_import_batch(str(inbox), url2, company="acme")
    assert {r["jobId"]: r["cached"] for r in again["results"]}["E2E-K1"] is True
