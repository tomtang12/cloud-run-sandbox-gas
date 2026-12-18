"""Top tier: Prefect orchestration of the cad-flow Cloud Run service.

Prefect owns everything BETWEEN jobs: discovering jobs, fan-out, bounded concurrency, retrying transient failures,
the human-review step and the batch report. It never looks inside a job: each job is one HTTP call to the Cloud Run
service, where one XState actor runs it and keeps its state in Google Cloud Storage.

    200 done | 202 awaitingReview | 422 deterministic failure (never retried)
    503 / 502 / 504 / 429 / network error -> TransientCadError -> retried (the service is idempotent per job bytes)

Run it where Prefect runs: a Cloud Run Job (one-shot batch), a Prefect worker, or locally:

    python -m orchestrator.cad_flows --company acme --inbox jobs/ --service https://cad-flow-xxxx.a.run.app --auth
    python -m orchestrator.cad_flows --company acme --review K11-001 --decision APPROVE --note "old die" --service ...

Every job belongs to ONE company: POST /v1/companies/<companyId>/jobs. The company comes from the job file
("companyId") or --company / $CAD_FLOW_COMPANY. The reviewer is the caller's identity (the ID token), not a field.

Job files: { "companyId"?, "jobId", "mode"?, "recipeId"?, "material", "length", "declared"?, "bom"?, "exclude"?,
             "sources": { key: "path.dwg" | "gs://bucket/x.dwg" } }
  mode: part (default) | assembly_single_dwg | huge_assembly_multi_dwg
Relative paths are read and sent inline (base64); gs:// URIs are sent as { uri } and read by the service itself.
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import sys
from pathlib import Path
from typing import Any, Callable

import httpx
from prefect import flow, get_run_logger, task
from prefect.artifacts import create_markdown_artifact
from prefect.futures import wait
from prefect.task_runners import ThreadPoolTaskRunner
from prefect.utilities.annotations import unmapped

MAX_WORKERS = max(1, int(os.environ.get("CAD_FLOW_MAX_WORKERS", "4")))
TRANSIENT_STATUS = {429, 500, 502, 503, 504}
DEFAULT_COMPANY = os.environ.get("CAD_FLOW_COMPANY")


class TransientCadError(RuntimeError):
    """Retryable: the service is temporarily unavailable or the store is down (HTTP 503 from the runner)."""


def fetch_id_token(audience: str) -> str:
    """Google-signed ID token for a private Cloud Run service (metadata server on GCP, ADC elsewhere)."""
    import google.auth.transport.requests  # noqa: PLC0415 - optional dependency, only when --auth is used
    import google.oauth2.id_token  # noqa: PLC0415

    return google.oauth2.id_token.fetch_id_token(google.auth.transport.requests.Request(), audience)


# indirection so tests can inject an httpx transport / token source without touching Prefect
CLIENT_FACTORY: Callable[[str, bool], httpx.Client] | None = None
TOKEN_FN: Callable[[str], str] = fetch_id_token


def auth_headers(token: str) -> dict[str, str]:
    """Authorization is for Cloud Run IAM (which strips its signature); cad-flow verifies X-Cad-Id-Token itself."""
    return {"Authorization": f"Bearer {token}", "X-Cad-Id-Token": token}


def make_client(service: str, auth: bool) -> httpx.Client:
    if CLIENT_FACTORY:
        return CLIENT_FACTORY(service, auth)
    headers = auth_headers(TOKEN_FN(service)) if auth else {}
    return httpx.Client(base_url=service, headers=headers, timeout=httpx.Timeout(300.0, connect=10.0))


def load_job(job_file: str) -> dict[str, Any]:
    """Job JSON -> request body: local drawing paths become inline base64, gs:// stays a URI."""
    jf = Path(job_file)
    job = json.loads(jf.read_text(encoding="utf-8-sig"))
    sources = {}
    for key, src in (job.get("sources") or {}).items():
        if isinstance(src, str) and src.startswith("gs://"):
            sources[key] = {"uri": src, "name": src.rsplit("/", 1)[-1]}
        elif isinstance(src, str):
            p = (jf.parent / src).resolve()
            sources[key] = {"name": p.name, "base64": base64.b64encode(p.read_bytes()).decode("ascii")}
        else:
            sources[key] = src
    job["sources"] = sources
    return job


def post(client: httpx.Client, path: str, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    try:
        r = client.post(path, json=body)
    except httpx.TransportError as e:
        raise TransientCadError(f"{path}: {e.__class__.__name__}: {e}") from e
    if r.status_code in TRANSIENT_STATUS:
        raise TransientCadError(f"{path}: HTTP {r.status_code} {r.text[:300]}")
    try:
        payload = r.json()
    except ValueError:
        payload = {"status": "error", "error": {"code": "E_BAD_RESPONSE", "message": r.text[:300]}}
    return r.status_code, payload


def _retry_only_transient(task, task_run, state) -> bool:  # noqa: ANN001 - Prefect callback signature
    try:
        state.result()
    except TransientCadError:
        return True
    except Exception:  # noqa: BLE001
        return False
    return False


@task(name="discover-jobs")
def discover_jobs(inbox: str) -> list[str]:
    """Deterministic job list: *.json in the inbox, sorted by name."""
    return [str(p) for p in sorted(Path(inbox).glob("*.json"))]


@task(name="submit-job", retries=3, retry_delay_seconds=[2, 10, 30], retry_condition_fn=_retry_only_transient)
def submit_job(job_file: str, service: str, auth: bool = False, company: str | None = None) -> dict[str, Any]:
    """One job = one POST /v1/companies/<cid>/jobs. Deterministic outcomes (done, review, failed 4xx) are data."""
    logger = get_run_logger()
    job = load_job(job_file)
    cid = job.pop("companyId", None) or company or DEFAULT_COMPANY
    if not cid:
        raise ValueError(f"{Path(job_file).name}: no companyId (job file, --company or CAD_FLOW_COMPANY)")
    with make_client(service, auth) as client:
        code, payload = post(client, f"/v1/companies/{cid}/jobs", job)
    result = {
        "job_file": Path(job_file).name,
        "companyId": cid,
        "jobId": payload.get("jobId") or job.get("jobId"),
        "mode": payload.get("mode") or job.get("mode") or "part",
        "http": code,
        "status": payload.get("status"),
        "verdict": payload.get("verdict"),
        "error": payload.get("error"),
        "cached": bool(payload.get("cached")),
        "findings": {k: [f["code"] for f in (s.get("findings") or [])] for k, s in (payload.get("parts") or {}).items() if s.get("findings")},
        "assembly": [f["code"] for f in ((payload.get("assembly") or {}).get("findings") or [])],
        "counts": payload.get("counts"),
        "artifacts": (payload.get("artifacts") or {}).get("files"),
    }
    (logger.info if result["status"] == "done" else logger.warning)("%s -> %s %s", result["jobId"], result["status"], result["findings"] or "")
    return result


def summarize(results: list[dict[str, Any]]) -> dict[str, Any]:
    counts: dict[str, int] = {}
    for r in results:
        counts[r["status"] or "error"] = counts.get(r["status"] or "error", 0) + 1
    alerts = []
    for r in results:
        if r["status"] == "failed":
            e = r.get("error") or {}
            alerts.append(f"FAILED {r['jobId']}: {e.get('code')} {e.get('message')}")
        elif r["status"] == "awaitingReview":
            codes = {c for cs in r["findings"].values() for c in cs} | set(r.get("assembly") or [])
            alerts.append(f"REVIEW {r['jobId']}: {', '.join(sorted(codes))}")
    return {"schema": "cad-flow/batch-report@2", "total": len(results), "counts": dict(sorted(counts.items())), "alerts": alerts, "results": results}


@flow(name="cad-import-batch", task_runner=ThreadPoolTaskRunner(max_workers=MAX_WORKERS))
def cad_import_batch(inbox: str, service: str, auth: bool = False, report_file: str | None = None, company: str | None = None) -> dict[str, Any]:
    """Fan out every job in the inbox to Cloud Run, wait for all, report, alert on failures and reviews."""
    jobs = discover_jobs(inbox)
    futures = submit_job.map(jobs, service=unmapped(service), auth=unmapped(auth), company=unmapped(company))
    wait(futures)
    results = []
    for jf, fut in zip(jobs, futures):
        if fut.state.is_completed():
            results.append(fut.result())
        else:  # retries exhausted on a transient error, or an unexpected exception
            results.append({"job_file": Path(jf).name, "companyId": company, "jobId": None, "mode": None, "http": None, "status": "failed", "verdict": None,
                            "cached": False, "findings": {}, "assembly": [], "counts": None, "artifacts": None, "error": {"code": "E_TRANSIENT_EXHAUSTED", "message": str(fut.state.message)}})
    report = summarize(results)
    logger = get_run_logger()
    for a in report["alerts"]:
        logger.warning(a)
    if report_file:
        Path(report_file).parent.mkdir(parents=True, exist_ok=True)
        Path(report_file).write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    rows = "\n".join(f"| {r.get('companyId') or ''} | {r['jobId'] or r['job_file']} | {r.get('mode') or ''} | {r['status']} | {r.get('verdict') or ''} | {(r.get('error') or {}).get('code', '')} |" for r in results)
    create_markdown_artifact(key="cad-import-batch", markdown=f"| company | job | mode | status | verdict | error |\n|---|---|---|---|---|---|\n{rows}\n", description="cad-import-batch")
    return report


@flow(name="cad-review")
def cad_review(job_id: str, service: str, decision: str = "APPROVE", note: str | None = None, auth: bool = False, company: str | None = None) -> dict[str, Any]:
    """Human gate: resume a paused job (its XState snapshot lives in GCS) with APPROVE / REJECT.
    The service records the caller's identity as the reviewer and requires the company role 'reviewer'."""
    if decision not in ("APPROVE", "REJECT"):
        raise ValueError("decision must be APPROVE or REJECT")
    cid = company or DEFAULT_COMPANY
    if not cid:
        raise ValueError("company is required (--company or CAD_FLOW_COMPANY)")
    with make_client(service, auth) as client:
        code, payload = post(client, f"/v1/companies/{cid}/jobs/{job_id}/events", {"type": decision, "note": note})
    return {"jobId": job_id, "http": code, **payload}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--service", default=os.environ.get("CAD_FLOW_URL", "http://localhost:8080"))
    ap.add_argument("--auth", action="store_true", help="send a Google ID token (private Cloud Run service)")
    ap.add_argument("--inbox")
    ap.add_argument("--report")
    ap.add_argument("--review")
    ap.add_argument("--decision", default="APPROVE", choices=["APPROVE", "REJECT"])
    ap.add_argument("--company", default=DEFAULT_COMPANY, help="company id (default $CAD_FLOW_COMPANY; a job file's companyId wins)")
    ap.add_argument("--note")
    a = ap.parse_args(argv)
    if a.review:
        r = cad_review(a.review, a.service, a.decision, a.note, a.auth, a.company)
        print(json.dumps(r, ensure_ascii=False))
        return 0 if r.get("status") in ("done", "rejected") else 1
    if not a.inbox:
        ap.error("--inbox or --review is required")
    report = cad_import_batch(a.inbox, a.service, a.auth, a.report, a.company)
    print(json.dumps({k: report[k] for k in ("total", "counts", "alerts")}, ensure_ascii=False, indent=2))
    return 0 if report["counts"].get("failed", 0) == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
