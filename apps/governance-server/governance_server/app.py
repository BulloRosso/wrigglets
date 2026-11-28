"""HTTP API of the governance server (internal network only; docs/governance.md).

Two bearer tokens: DECIDE_TOKEN for the enforcement points (MCP gateway, later the enterprise core), ADMIN_TOKEN for the
control plane (rules bundle, ledger, validation). Neither the console nor the agents reach this service directly.
"""

from __future__ import annotations

import hmac
import json
import logging
import os
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from typing import Annotated, Any, Literal

from fastapi import Depends, FastAPI, Header, HTTPException, Query
from pydantic import BaseModel, Field

from .config import Settings
from .gate import Gate
from .ledger import Ledger
from .opa_runtime import OpaRuntime, find_opa
from .scanner import load_rules, scan

log = logging.getLogger("governance")

AGENT = r"^[a-z][a-z0-9-]{1,31}$"
TOOL = r"^[A-Za-z0-9_.:-]{1,200}$"


class Identity(BaseModel):
    type: Literal["service", "user"] = "service"
    upn: str | None = Field(default=None, max_length=320)
    oid: str | None = Field(default=None, max_length=200)


class Task(BaseModel):
    id: str | None = Field(default=None, max_length=200)
    step: str | None = Field(default=None, max_length=20)


class ToolDecisionIn(BaseModel):
    agent: str = Field(pattern=AGENT)
    tool: str = Field(pattern=TOOL)
    identity: Identity = Identity()
    task: Task | None = None
    fingerprint: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    recipients: list[Annotated[str, Field(max_length=320)]] = Field(default_factory=list, max_length=50)


class VisibleIn(BaseModel):
    agent: str = Field(pattern=AGENT)
    identity: Identity = Identity()
    tools: list[str] = Field(max_length=2000)
    fingerprints: dict[str, str] = Field(default_factory=dict)


class ScanIn(BaseModel):
    tools: list[dict[str, Any]] = Field(max_length=2000)
    rules: str | None = Field(default=None, max_length=200_000)


class BundleIn(BaseModel):
    revision: str = Field(min_length=6, max_length=80)
    configRevision: str | None = Field(default=None, max_length=80)
    mode: Literal["off", "observe", "enforce"]
    by: str | None = Field(default=None, max_length=320)
    data: dict[str, Any]
    policies: dict[str, str]


class ValidateIn(BaseModel):
    policies: dict[str, str]


class ReplayIn(BaseModel):
    """Evaluates recorded calls against a candidate rule set without loading it ("what would change")."""

    data: dict[str, Any]
    calls: list[ToolDecisionIn] = Field(max_length=500)


def create_app(settings: Settings) -> FastAPI:
    state_file = settings.data_dir / "bundle.json"
    opa = OpaRuntime(find_opa(settings.opa_bin), settings.opa_addr)
    ledger = Ledger(settings.data_dir / "audit", settings.ledger_key, settings.ledger_max_bytes)
    gate = Gate(opa.url, ledger, settings.data_dir)
    meta: dict[str, Any] = {"appliedAt": None, "configRevision": None, "policies": []}

    def apply(bundle: dict[str, Any]) -> None:
        policies = {k: v for k, v in bundle["policies"].items() if k.endswith(".rego") and not k.endswith("_test.rego")}
        opa.load(policies, bundle["data"])
        gate.revision = bundle["revision"]
        gate.mode = bundle["mode"]
        meta.update({"appliedAt": datetime.now(timezone.utc).isoformat(), "configRevision": bundle.get("configRevision"), "policies": sorted(policies)})

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        opa.start()
        if state_file.exists():
            try:
                apply(json.loads(state_file.read_text(encoding="utf-8")))
                log.info("rules of revision %s loaded from disk", gate.revision)
            except Exception as e:  # noqa: BLE001 - a broken file must not keep the server from starting (fail closed)
                log.error("stored rules could not be loaded: %s", e)
        yield
        opa.stop()

    app = FastAPI(title="governance-server", version="0.1.0", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)

    def bearer(expected: str):
        def check(authorization: str = Header(default="")) -> None:
            token = authorization.removeprefix("Bearer ").strip()
            if not token or not hmac.compare_digest(token, expected):
                raise HTTPException(401, "unauthorized")

        return check

    decider = Depends(bearer(settings.decide_token))
    admin = Depends(bearer(settings.admin_token))

    @app.get("/health")
    def health() -> dict[str, Any]:
        ok = opa.healthy()
        return {"status": "ok" if ok else "degraded", "opa": ok, "revision": gate.revision, "mode": gate.mode, **meta}

    @app.post("/v1/decide/tool", dependencies=[decider])
    def decide_tool(body: ToolDecisionIn) -> dict[str, Any]:
        return gate.decide_tool(body.agent, body.tool, body.identity.model_dump(), body.task.model_dump() if body.task else None, fingerprint=body.fingerprint, recipients=body.recipients)

    @app.post("/v1/visible/tools", dependencies=[decider])
    def visible(body: VisibleIn) -> dict[str, Any]:
        return gate.visible_tools(body.agent, body.identity.model_dump(), body.tools, body.fingerprints)

    @app.put("/v1/bundle", dependencies=[admin])
    def put_bundle(body: BundleIn) -> dict[str, Any]:
        previous = {"revision": gate.revision, "mode": gate.mode}
        bundle = body.model_dump()
        try:
            apply(bundle)
        except ValueError as e:
            # keep serving the previous rules; the control plane reports the error
            if previous["revision"] and state_file.exists():
                apply(json.loads(state_file.read_text(encoding="utf-8")))
            raise HTTPException(422, str(e)) from e
        tmp = state_file.with_suffix(".tmp")
        tmp.write_text(json.dumps(bundle), encoding="utf-8")
        os.replace(tmp, state_file)
        if previous["revision"] != body.revision or previous["mode"] != body.mode:
            ledger.write(
                event_type="policy_updated",
                agent=f"person:{body.by}" if body.by else "system",
                action="rules.apply",
                outcome="success",
                data={"revision": body.revision, "configRevision": body.configRevision, "mode": body.mode, "previous": previous, "policies": meta["policies"]},
            )
        return {"ok": True, "revision": gate.revision, "mode": gate.mode}

    @app.post("/v1/validate", dependencies=[admin])
    def validate(body: ValidateIn) -> dict[str, Any]:
        return opa.validate(body.policies)

    @app.post("/v1/replay/tools", dependencies=[admin])
    def replay(body: ReplayIn) -> dict[str, Any]:
        """Decisions of the given calls under candidate data, evaluated by the loaded policy (no ledger entries)."""
        if not state_file.exists():
            raise HTTPException(409, "no rules loaded")
        current = json.loads(state_file.read_text(encoding="utf-8"))
        policies = {k: v for k, v in current.get("policies", {}).items() if k.endswith(".rego") and not k.endswith("_test.rego")}
        calls = [{"agent": c.agent, "tool": c.tool, "identity": c.identity.model_dump(exclude_none=True)} for c in body.calls]
        try:
            out = opa.eval_offline(policies, body.data, "[d | some c in input.calls; d := data.governance.tools.decision with input as c]", {"calls": calls})
        except ValueError as e:
            raise HTTPException(422, str(e)) from e
        return {"decisions": out or []}

    @app.post("/v1/scan/tools", dependencies=[admin])
    def scan_tools(body: ScanIn) -> dict[str, Any]:
        """Findings of the toolkit's MCPSecurityScanner for the given definitions under the given rule set."""
        try:
            return scan(body.tools, body.rules)
        except ValueError as e:
            raise HTTPException(422, str(e)) from e

    @app.post("/v1/scan/validate", dependencies=[admin])
    def scan_validate(body: ScanIn) -> dict[str, Any]:
        """Does the rule set load (every expression compiles)? For liquid/validate."""
        try:
            _cfg, groups, ruleset = load_rules(body.rules)
            return {"ok": True, "ruleset": ruleset, "name_sharing": [sorted(g) for g in groups]}
        except ValueError as e:
            return {"ok": False, "error": str(e)}

    @app.get("/v1/sessions", dependencies=[admin])
    def sessions() -> dict[str, Any]:
        """Session memory: what each task has seen (for the console)."""
        return gate.sessions.list()

    @app.get("/v1/audit", dependencies=[admin])
    def audit(
        limit: int = Query(200, ge=1, le=2000),
        agent: str | None = Query(None, pattern=AGENT),
        outcome: str | None = Query(None, max_length=40),
        event_type: str | None = Query(None, max_length=60),
        since: str | None = Query(None, max_length=40),
        q: str | None = Query(None, max_length=200),
    ) -> list[dict[str, Any]]:
        return ledger.query(limit=limit, agent=agent, outcome=outcome, event_type=event_type, since=since, text=q)

    @app.get("/v1/audit/verify", dependencies=[admin])
    def verify() -> dict[str, Any]:
        return ledger.verify()

    @app.get("/v1/stats", dependencies=[admin])
    def stats(hours: int = Query(24, ge=1, le=24 * 30)) -> dict[str, Any]:
        return ledger.stats(hours)

    @app.post("/v1/events", dependencies=[admin])
    def event(body: dict[str, Any]) -> dict[str, Any]:
        """Entries written by the control plane (for example a matrix change proposed for review)."""
        allowed = {"rules_change_proposed", "rules_change_committed", "mode_change_requested", "owasp_evidence", "tool_scan"}
        et = str(body.get("event_type", ""))
        if et not in allowed:
            raise HTTPException(400, f"event_type must be one of {sorted(allowed)}")
        return ledger.write(event_type=et, agent=f"person:{body.get('by')}" if body.get("by") else "system", action=str(body.get("action", et))[:200], outcome="success", data=body.get("data") or {})

    return app


def main() -> None:
    import uvicorn

    logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO").upper(), format='{"level":"%(levelname)s","logger":"%(name)s","msg":"%(message)s"}')
    settings = Settings.from_env()
    uvicorn.run(create_app(settings), host="0.0.0.0", port=settings.port, log_level="warning", access_log=False)  # noqa: S104 - container network


if __name__ == "__main__":
    main()
