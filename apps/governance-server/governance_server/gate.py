"""The policy gate: decisions through Agent Mesh's OPA evaluator, recorded in the ledger.

Fail closed: no rules loaded, OPA unreachable or an unexpected answer is a deny with the reason. Whether a deny blocks
the call is decided by the caller from the mode (observe: logged as "would_deny", enforce: blocked).
"""

from __future__ import annotations

import json
import os
import threading
import time
from pathlib import Path
from typing import Any

from agentmesh.governance.opa import OPAEvaluator

from .ledger import Ledger

TOOL_QUERY = "data.governance.tools.decision"
VISIBLE_QUERY = "data.governance.tools.visible"


SESSION_TTL_S = 12 * 3600


class Sessions:
    """Session memory: what each task of an agent has seen (data classes, classes), persisted across restarts.

    A forgotten mark would let confidential data out (fail open), so the state is written on every change.
    """

    def __init__(self, path: Path) -> None:
        self._path = path
        self._lock = threading.Lock()
        self._s: dict[str, dict[str, Any]] = {}
        if path.exists():
            try:
                self._s = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                self._s = {}

    @staticmethod
    def key(agent: str, task: dict[str, Any] | None) -> str:
        return f"{agent}:{(task or {}).get('id') or '-'}"

    def get(self, key: str) -> dict[str, Any]:
        with self._lock:
            s = self._s.get(key)
            if s and time.time() - s.get("at", 0) > SESSION_TTL_S:
                self._s.pop(key, None)
                s = None
            return {"data_classes": sorted(s["data_classes"]), "classes": sorted(s["classes"])} if s else {}

    def mark(self, key: str, marks: list[dict[str, Any]]) -> dict[str, Any]:
        with self._lock:
            s = self._s.setdefault(key, {"data_classes": [], "classes": [], "at": time.time()})
            s["data_classes"] = sorted(set(s["data_classes"]) | {str(m.get("data_class")) for m in marks})
            s["classes"] = sorted(set(s["classes"]) | {str(m.get("class")) for m in marks})
            s["at"] = time.time()
            now = time.time()
            self._s = {k: v for k, v in self._s.items() if now - v.get("at", 0) <= SESSION_TTL_S}
            tmp = self._path.with_suffix(".tmp")
            tmp.write_text(json.dumps(self._s), encoding="utf-8")
            os.replace(tmp, self._path)
            return {"data_classes": s["data_classes"], "classes": s["classes"]}

    def list(self) -> dict[str, dict[str, Any]]:
        with self._lock:
            now = time.time()
            return {k: v for k, v in self._s.items() if now - v.get("at", 0) <= SESSION_TTL_S}


class Gate:
    def __init__(self, opa_url: str, ledger: Ledger, data_dir: Path | None = None) -> None:
        self._opa = OPAEvaluator(mode="remote", opa_url=opa_url, timeout_seconds=2.0)
        self._ledger = ledger
        self.sessions = Sessions((data_dir or Path("/data")) / "sessions.json")
        self.revision: str | None = None
        self.mode: str = "off"

    def _eval(self, query: str, input_data: dict[str, Any]) -> tuple[Any, str | None, float]:
        started = time.perf_counter()
        d = self._opa.evaluate(query, input_data)
        ms = (time.perf_counter() - started) * 1000
        if d.error:
            return None, d.error, ms
        result = (d.raw_result or {}).get("result")
        return result, None if result is not None else "the policy returned no result", ms

    def decide_tool(self, agent: str, tool: str, identity: dict[str, Any], task: dict[str, Any] | None, record: bool = True, fingerprint: str | None = None, recipients: list[str] | None = None) -> dict[str, Any]:
        identity = {"type": "user", "upn": str(identity.get("upn", "")), "oid": str(identity.get("oid", ""))} if identity.get("type") == "user" else {"type": "service"}
        if not self.revision:
            out: dict[str, Any] = {"allow": False, "reason": "no governance rules are loaded (fail closed)", "rule": "", "identity": identity["type"], "roles": [], "error": True}
            ms = 0.0
        else:
            session_key = Sessions.key(agent, task)
            inp: dict[str, Any] = {"agent": agent, "tool": tool, "identity": identity, "session": self.sessions.get(session_key), "recipients": recipients or []}
            if fingerprint:
                inp["fingerprint"] = fingerprint
            result, err, ms = self._eval(TOOL_QUERY, inp)
            if err or not isinstance(result, dict) or "allow" not in result:
                out = {"allow": False, "reason": f"policy evaluation failed (fail closed): {err or 'unexpected result'}", "rule": "", "identity": identity["type"], "roles": [], "error": True}
            else:
                out = {"allow": bool(result["allow"]), "reason": str(result.get("reason", "")), "rule": str(result.get("rule", "")), "identity": identity["type"], "roles": list(result.get("roles", [])), "error": False}
                # session memory: an allowed call that returns confidential data marks the task (only when it really runs)
                marks = result.get("marks") or []
                if out["allow"] and marks and record:
                    out["session"] = self.sessions.mark(session_key, marks)
        out.update({"mode": self.mode, "revision": self.revision, "ms": round(ms, 2)})
        if record:
            outcome = "allowed" if out["allow"] else ("denied" if self.mode == "enforce" else "would_deny")
            if out.get("error"):
                outcome = "error" if self.mode != "enforce" else "denied"
            self._ledger.write(
                event_type="policy_evaluation" if out["allow"] else "policy_violation",
                agent=agent,
                action=tool,
                resource=tool.split("__", 1)[0] if "__" in tool else None,
                outcome=outcome,
                decision="allow" if out["allow"] else "deny",
                rule=out["rule"],
                data={
                    "kind": "tool_call",
                    "identity": identity["type"],
                    "upn": identity.get("upn") or None,
                    "roles": out["roles"],
                    "reason": out["reason"],
                    "mode": self.mode,
                    "revision": self.revision,
                    "task": (task or {}).get("id"),
                    "step": (task or {}).get("step"),
                    "ms": out["ms"],
                    "fingerprint": fingerprint[:16] if fingerprint else None,
                    "recipient_domains": sorted({r.rsplit("@", 1)[-1].lower() for r in recipients}) if recipients else None,
                    "session": out.get("session"),
                },
                session=(task or {}).get("id"),
            )
        return out

    def visible_tools(self, agent: str, identity: dict[str, Any], tools: list[str], fingerprints: dict[str, str] | None = None) -> dict[str, Any]:
        identity = {"type": "user", "upn": str(identity.get("upn", "")), "oid": str(identity.get("oid", ""))} if identity.get("type") == "user" else {"type": "service"}
        if not self.revision:
            return {"tools": [], "error": "no governance rules are loaded (fail closed)", "revision": None}
        result, err, _ = self._eval(VISIBLE_QUERY, {"agent": agent, "identity": identity, "tools": tools, "fingerprints": fingerprints or {}})
        if err or not isinstance(result, list):
            return {"tools": [], "error": f"policy evaluation failed (fail closed): {err or 'unexpected result'}", "revision": self.revision}
        return {"tools": [str(t) for t in result], "revision": self.revision}
