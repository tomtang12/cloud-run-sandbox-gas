"""Prefect flows against a fake cad-flow service (httpx.MockTransport): fan-out, retry policy, review, auth."""
from __future__ import annotations

import base64
import json
from pathlib import Path

import httpx
import pytest

from orchestrator import cad_flows

FIX = Path(__file__).resolve().parents[2] / "test" / "fixtures"


class FakeService:
    """Answers like src/server.mjs (/v1/companies/<cid>/jobs[/<id>/events]): verdict chosen by jobId prefix;
    TRANSIENT-n fails n times with 503 first; the reviewer is the caller (token), never a body field."""

    def __init__(self):
        self.calls: list[tuple[str, str, dict]] = []
        self.flaky: dict[str, int] = {}
        self.headers: list[dict] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content or b"{}")
        self.calls.append((request.method, request.url.path, body))
        self.headers.append(dict(request.headers))
        parts = request.url.path.split("/")
        assert parts[1:3] == ["v1", "companies"], request.url.path
        if request.url.path.endswith("/events"):
            job_id = parts[5]
            assert "by" not in body
            if job_id == "NOPE":
                return httpx.Response(404, json={"status": "error", "error": {"code": "E_NOT_FOUND"}})
            st = "done" if body["type"] == "APPROVE" else "rejected"
            return httpx.Response(200, json={"status": st, "jobId": job_id, "review": {"decision": st, "by": "qa@acme.example", "note": body.get("note")}})
        jid = body["jobId"]
        assert "companyId" not in body, "the company is in the path"
        if parts[3] == "beta" and jid.startswith("OTHER"):
            return httpx.Response(403, json={"status": "error", "error": {"code": "E_FORBIDDEN", "message": "not a member of beta"}})
        if jid.startswith("TRANSIENT"):
            left = self.flaky.setdefault(jid, int(jid.split("-")[1]))
            if left > 0:
                self.flaky[jid] = left - 1
                return httpx.Response(503, json={"status": "failed", "error": {"code": "E_STORE", "retryable": True}})
        if jid.startswith("DOWN"):
            return httpx.Response(503, json={"status": "failed", "error": {"code": "E_STORE", "retryable": True}})
        if jid.startswith("BAD"):
            return httpx.Response(422, json={"status": "failed", "jobId": jid, "error": {"code": "E_UNKNOWN_DWG_PATTERN", "message": "ambiguous"}})
        if jid.startswith("REV"):
            return httpx.Response(202, json={"status": "awaitingReview", "jobId": jid, "verdict": "review", "parts": {"section": {"findings": [{"code": "V_CAVITY_ZERO_WALL"}]}}})
        if jid.startswith("ASM"):
            return httpx.Response(202, json={"status": "awaitingReview", "jobId": jid, "mode": "assembly_single_dwg", "verdict": "review",
                                             "counts": {"parts": 3, "pass": 3}, "parts": {"s.R1C1": {"findings": []}, "s.R1C2": {"findings": []}},
                                             "assembly": {"verdict": "review", "findings": [{"code": "A_CODE_CONFLICT"}, {"code": "A_UNLABELED"}]}})
        return httpx.Response(200, json={"status": "done", "jobId": jid, "verdict": "pass", "parts": {"section": {"findings": []}}, "artifacts": {"files": ["summary.json"]}})


@pytest.fixture()
def service(monkeypatch):
    svc = FakeService()

    def factory(base: str, auth: bool) -> httpx.Client:
        headers = {"Authorization": f"Bearer {cad_flows.TOKEN_FN(base)}"} if auth else {}
        return httpx.Client(base_url=base, headers=headers, transport=httpx.MockTransport(svc.handler))

    monkeypatch.setattr(cad_flows, "CLIENT_FACTORY", factory)
    monkeypatch.setattr(cad_flows, "TOKEN_FN", lambda aud: f"tok-for-{aud}")
    # no real waiting between retries in tests
    monkeypatch.setattr(cad_flows, "submit_job", cad_flows.submit_job.with_options(retry_delay_seconds=0))
    return svc


def write_job(inbox: Path, job_id: str, sources: dict, **extra) -> None:
    (inbox / f"{job_id}.json").write_text(json.dumps({"jobId": job_id, "material": "AL6063-T5", "length": 1000, "sources": sources, **extra}), encoding="utf-8")


def test_load_job_inlines_local_drawings_and_keeps_gs_uris(tmp_path):
    (tmp_path / "d").mkdir()
    (tmp_path / "d" / "K1.dwg").write_bytes((FIX / "K1.dwg").read_bytes())
    write_job(tmp_path, "J1", {"a": "d/K1.dwg", "b": "gs://cad-bucket/in/K9.dxf"})
    job = cad_flows.load_job(str(tmp_path / "J1.json"))
    assert job["sources"]["a"]["name"] == "K1.dwg"
    assert base64.b64decode(job["sources"]["a"]["base64"]) == (FIX / "K1.dwg").read_bytes()
    assert job["sources"]["b"] == {"uri": "gs://cad-bucket/in/K9.dxf", "name": "K9.dxf"}


def test_batch_fan_out_counts_alerts_and_report(tmp_path, service):
    for jid in ["OK-1", "OK-2", "REV-1", "BAD-1"]:
        write_job(tmp_path, jid, {"section": "gs://cad-bucket/in/K1.dwg"})
    report_file = tmp_path / "out" / "report.json"
    report = cad_flows.cad_import_batch(str(tmp_path), "https://cad.example", report_file=str(report_file), company="acme")
    assert report["total"] == 4
    assert {c[1] for c in service.calls} == {"/v1/companies/acme/jobs"}
    assert report["counts"] == {"awaitingReview": 1, "done": 2, "failed": 1}
    assert report["alerts"] == ["FAILED BAD-1: E_UNKNOWN_DWG_PATTERN ambiguous", "REVIEW REV-1: V_CAVITY_ZERO_WALL"]
    assert json.loads(report_file.read_text(encoding="utf-8"))["counts"] == report["counts"]
    assert len(service.calls) == 4  # 422 is NOT retried


def test_transient_503_is_retried_then_succeeds(tmp_path, service):
    write_job(tmp_path, "TRANSIENT-2", {"section": "gs://b/x.dxf"})
    report = cad_flows.cad_import_batch(str(tmp_path), "https://cad.example", company="acme")
    assert report["counts"] == {"done": 1}
    assert len(service.calls) == 3  # 2 x 503, then 200


def test_retries_exhausted_becomes_failed_row(tmp_path, service):
    write_job(tmp_path, "DOWN-1", {"section": "gs://b/x.dxf"})
    report = cad_flows.cad_import_batch(str(tmp_path), "https://cad.example", company="acme")
    assert report["counts"] == {"failed": 1}
    assert report["results"][0]["error"]["code"] == "E_TRANSIENT_EXHAUSTED"
    assert len(service.calls) == 4  # 1 + 3 retries


def test_review_flow_approve_reject_and_missing(service):
    r = cad_flows.cad_review("REV-1", "https://cad.example", "APPROVE", note="old die", company="acme")
    assert (r["http"], r["status"], r["review"]["by"], r["review"]["note"]) == (200, "done", "qa@acme.example", "old die")
    assert cad_flows.cad_review("REV-2", "https://cad.example", "REJECT", company="acme")["status"] == "rejected"
    assert cad_flows.cad_review("NOPE", "https://cad.example", company="acme")["http"] == 404
    assert service.calls[0][1] == "/v1/companies/acme/jobs/REV-1/events"
    with pytest.raises(ValueError):
        cad_flows.cad_review("REV-1", "https://cad.example", "MAYBE", company="acme")
    with pytest.raises(ValueError, match="company"):
        cad_flows.cad_review("REV-1", "https://cad.example")


def test_company_from_job_file_wins_and_assembly_findings_are_reported(tmp_path, service):
    write_job(tmp_path, "ASM-1", {"sheet": "gs://b/Kbase.dwg"}, mode="assembly_single_dwg", assemblyCode="KBASE")
    write_job(tmp_path, "OTHER-1", {"section": "gs://b/x.dxf"}, companyId="beta")
    report = cad_flows.cad_import_batch(str(tmp_path), "https://cad.example", company="acme")
    assert sorted(c[1] for c in service.calls) == ["/v1/companies/acme/jobs", "/v1/companies/beta/jobs"]  # fan-out order varies
    asm, other = report["results"]
    assert (asm["mode"], asm["counts"], asm["assembly"], asm["findings"]) == ("assembly_single_dwg", {"parts": 3, "pass": 3}, ["A_CODE_CONFLICT", "A_UNLABELED"], {})
    assert (other["companyId"], other["http"], other["status"]) == ("beta", 403, "error")  # 403 is not retried
    assert report["alerts"] == ["REVIEW ASM-1: A_CODE_CONFLICT, A_UNLABELED"]
    assert len(service.calls) == 2


def test_job_without_any_company_is_a_failed_row_not_a_request(tmp_path, service, monkeypatch):
    monkeypatch.setattr(cad_flows, "DEFAULT_COMPANY", None)
    write_job(tmp_path, "OK-NOCID", {"section": "gs://b/x.dxf"})
    report = cad_flows.cad_import_batch(str(tmp_path), "https://cad.example")
    assert report["counts"] == {"failed": 1}
    assert service.calls == []


def test_auth_sends_google_id_token_for_the_service_audience(tmp_path, service):
    write_job(tmp_path, "OK-AUTH", {"section": "gs://b/x.dxf"})
    cad_flows.cad_import_batch(str(tmp_path), "https://cad.example", auth=True, company="acme")
    assert service.headers[0]["authorization"] == "Bearer tok-for-https://cad.example"


def test_network_error_is_transient():
    def boom(request):
        raise httpx.ConnectError("refused")

    with httpx.Client(base_url="https://x", transport=httpx.MockTransport(boom)) as c, pytest.raises(cad_flows.TransientCadError):
        cad_flows.post(c, "/v1/jobs", {})
