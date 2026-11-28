"""End-to-end tests of the governance server with a real OPA binary (run in the image, see README.md)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from governance_server.app import create_app
from governance_server.config import Settings

HERE = Path(__file__).resolve()
# in the repository: <repo>/policies/governance; inside the image: /app/policies (seed rules next to the app)
CANDIDATES = [HERE.parents[1] / "policies", *([HERE.parents[3] / "policies" / "governance"] if len(HERE.parents) > 3 else [])]
POLICIES = next(({p.name: p.read_text(encoding="utf-8") for p in d.glob("*.rego")} for d in CANDIDATES if any(d.glob("*.rego"))), {})

DECIDE = {"authorization": "Bearer decide-token-0123456789"}
ADMIN = {"authorization": "Bearer admin-token-0123456789"}

DATA = {
    "tools": {"agents": {"max": {
        "crm__*": {"service": False, "roles": ["approver"], "people": []},
        "crm__list_customers": {"service": True, "roles": ["user"], "people": []},
    }}},
    "people": {"ben@example.com": {"upn": "ben@example.com", "oid": "u-ben", "roles": {"max": ["user"]}}},
}


def settings(tmp: Path, port: int) -> Settings:
    return Settings(port=0, data_dir=tmp, opa_bin="/usr/local/bin/opa", opa_addr=f"127.0.0.1:{port}", decide_token="decide-token-0123456789", admin_token="admin-token-0123456789", ledger_key=b"ledger-key-0123456789", ledger_max_bytes=0)


@pytest.fixture()
def client(tmp_path: Path):
    import socket

    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    with TestClient(create_app(settings(tmp_path, port))) as c:
        yield c


def bundle(mode: str = "enforce", data: dict | None = None, revision: str = "rev-000001") -> dict:
    return {"revision": revision, "mode": mode, "by": "admin@example.com", "data": data or DATA, "policies": POLICIES}


def test_tokens_are_required(client: TestClient):
    assert client.post("/v1/decide/tool", json={"agent": "max", "tool": "crm__x"}).status_code == 401
    assert client.post("/v1/decide/tool", json={"agent": "max", "tool": "crm__x"}, headers=ADMIN).status_code == 401
    assert client.put("/v1/bundle", json=bundle(), headers=DECIDE).status_code == 401


def test_fail_closed_without_rules(client: TestClient):
    d = client.post("/v1/decide/tool", json={"agent": "max", "tool": "crm__list_customers"}, headers=DECIDE).json()
    assert d["allow"] is False and d["error"] is True
    assert client.post("/v1/visible/tools", json={"agent": "max", "tools": ["crm__list_customers"]}, headers=DECIDE).json()["tools"] == []


def test_decisions_and_ledger(client: TestClient):
    assert client.put("/v1/bundle", json=bundle(), headers=ADMIN).json()["revision"] == "rev-000001"
    allow = client.post("/v1/decide/tool", json={"agent": "max", "tool": "crm__list_customers", "identity": {"type": "service"}, "task": {"id": "t-1"}}, headers=DECIDE).json()
    assert allow["allow"] is True and allow["rule"] == "crm__list_customers"
    deny = client.post("/v1/decide/tool", json={"agent": "max", "tool": "crm__create_order", "identity": {"type": "user", "upn": "ben@example.com", "oid": "u-ben"}}, headers=DECIDE).json()
    assert deny["allow"] is False and deny["roles"] == ["user"]
    entries = client.get("/v1/audit", headers=ADMIN).json()
    assert [e["outcome"] for e in entries[:2]] == ["denied", "allowed"]
    assert entries[0]["matched_rule"] == "crm__*" and entries[0]["data"]["upn"] == "ben@example.com"
    assert any(e["event_type"] == "policy_updated" for e in entries)
    assert client.get("/v1/audit?agent=max&outcome=allowed", headers=ADMIN).json()[0]["action"] == "crm__list_customers"
    v = client.get("/v1/audit/verify", headers=ADMIN).json()
    assert v["valid"] is True and v["entries"] == 3
    assert client.get("/v1/stats", headers=ADMIN).json()["outcomes"] == {"allowed": 1, "denied": 1}


def test_observe_mode_records_would_deny(client: TestClient):
    client.put("/v1/bundle", json=bundle("observe"), headers=ADMIN)
    d = client.post("/v1/decide/tool", json={"agent": "max", "tool": "crm__create_order"}, headers=DECIDE).json()
    assert d["allow"] is False and d["mode"] == "observe"
    assert client.get("/v1/audit?limit=1", headers=ADMIN).json()[0]["outcome"] == "would_deny"


def test_visible_tools(client: TestClient):
    client.put("/v1/bundle", json=bundle(), headers=ADMIN)
    r = client.post("/v1/visible/tools", json={"agent": "max", "identity": {"type": "service"}, "tools": ["crm__list_customers", "crm__create_order", "web__search"]}, headers=DECIDE).json()
    assert r["tools"] == ["crm__list_customers"]


def test_tampered_ledger_is_detected(client: TestClient, tmp_path: Path):
    client.put("/v1/bundle", json=bundle(), headers=ADMIN)
    for _ in range(3):
        client.post("/v1/decide/tool", json={"agent": "max", "tool": "crm__create_order"}, headers=DECIDE)
    f = tmp_path / "audit" / "ledger.jsonl"
    lines = f.read_text(encoding="utf-8").splitlines()
    doctored = json.loads(lines[2])
    doctored["outcome"] = "allowed"
    lines[2] = json.dumps(doctored, sort_keys=True)
    f.write_text("\n".join(lines) + "\n", encoding="utf-8")
    v = client.get("/v1/audit/verify", headers=ADMIN).json()
    assert v["valid"] is False and any("content hash mismatch" in e for e in v["errors"])


def test_invalid_rules_keep_previous(client: TestClient):
    client.put("/v1/bundle", json=bundle(), headers=ADMIN)
    broken = bundle(revision="rev-000002")
    broken["policies"] = {"tools.rego": "package governance.tools\nthis is not rego"}
    assert client.put("/v1/bundle", json=broken, headers=ADMIN).status_code == 422
    assert client.get("/health").json()["revision"] == "rev-000001"
    assert client.post("/v1/decide/tool", json={"agent": "max", "tool": "crm__list_customers"}, headers=DECIDE).json()["allow"] is True


def test_validate(client: TestClient):
    ok = client.post("/v1/validate", json={"policies": POLICIES}, headers=ADMIN).json()
    assert ok["ok"] is True and ok["tests"]["passed"] >= 10
    bad = client.post("/v1/validate", json={"policies": {**POLICIES, "x_test.rego": "package x_test\nimport rego.v1\ntest_fails if false"}}, headers=ADMIN).json()
    assert bad["ok"] is False


def test_replay_does_not_touch_live_rules(client: TestClient):
    client.put("/v1/bundle", json=bundle(), headers=ADMIN)
    candidate = json.loads(json.dumps(DATA))
    candidate["tools"]["agents"]["max"]["crm__list_customers"]["service"] = False
    r = client.post("/v1/replay/tools", json={"data": candidate, "calls": [{"agent": "max", "tool": "crm__list_customers"}]}, headers=ADMIN).json()
    assert r["decisions"][0]["allow"] is False
    assert client.post("/v1/decide/tool", json={"agent": "max", "tool": "crm__list_customers"}, headers=DECIDE).json()["allow"] is True


def test_ontology_access(client: TestClient):
    data = json.loads(json.dumps(DATA))
    data["tools"]["agents"]["max"]["onto__*"] = {"service": True, "roles": ["user"], "people": []}
    data["ontology"] = {
        "upstreams": ["onto"],
        "classes": {"Customer": {"data_class": "confidential", "mcp_group": "crm"}, "Campaign": {"data_class": "internal", "mcp_group": "crm"}},
        "actions": {"list_customers": {"target": "Customer", "read_only": True, "mcp_group": "crm"}, "list_campaigns": {"target": "Campaign", "read_only": True, "mcp_group": "crm"}},
    }
    data["access"] = {"agents": {"max": {"classes": {"Customer": {"read": "user", "write": "deny"}}, "domains": {}, "data_classes": {}}}}
    assert client.put("/v1/bundle", json=bundle(data=data), headers=ADMIN).status_code == 200
    svc = client.post("/v1/decide/tool", json={"agent": "max", "tool": "onto__list_customers"}, headers=DECIDE).json()
    assert svc["allow"] is False and "only when a signed-in person" in svc["reason"] and svc["rule"] == "access:Customer.read"
    assert client.post("/v1/decide/tool", json={"agent": "max", "tool": "onto__list_customers", "identity": {"type": "user", "upn": "ben@example.com"}}, headers=DECIDE).json()["allow"] is True
    assert client.post("/v1/decide/tool", json={"agent": "max", "tool": "onto__list_campaigns"}, headers=DECIDE).json()["allow"] is True
