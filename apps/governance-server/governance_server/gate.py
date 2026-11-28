"""The policy gate: decisions through Agent Mesh's OPA evaluator, recorded in the ledger.

Fail closed: no rules loaded, OPA unreachable or an unexpected answer is a deny with the reason. Whether a deny blocks
the call is decided by the caller from the mode (observe: logged as "would_deny", enforce: blocked).
"""

from __future__ import annotations

import time
from typing import Any

from agentmesh.governance.opa import OPAEvaluator

from .ledger import Ledger

TOOL_QUERY = "data.governance.tools.decision"
VISIBLE_QUERY = "data.governance.tools.visible"


class Gate:
    def __init__(self, opa_url: str, ledger: Ledger) -> None:
        self._opa = OPAEvaluator(mode="remote", opa_url=opa_url, timeout_seconds=2.0)
        self._ledger = ledger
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

    def decide_tool(self, agent: str, tool: str, identity: dict[str, Any], task: dict[str, Any] | None, record: bool = True) -> dict[str, Any]:
        identity = {"type": "user", "upn": str(identity.get("upn", "")), "oid": str(identity.get("oid", ""))} if identity.get("type") == "user" else {"type": "service"}
        if not self.revision:
            out: dict[str, Any] = {"allow": False, "reason": "no governance rules are loaded (fail closed)", "rule": "", "identity": identity["type"], "roles": [], "error": True}
            ms = 0.0
        else:
            result, err, ms = self._eval(TOOL_QUERY, {"agent": agent, "tool": tool, "identity": identity})
            if err or not isinstance(result, dict) or "allow" not in result:
                out = {"allow": False, "reason": f"policy evaluation failed (fail closed): {err or 'unexpected result'}", "rule": "", "identity": identity["type"], "roles": [], "error": True}
            else:
                out = {"allow": bool(result["allow"]), "reason": str(result.get("reason", "")), "rule": str(result.get("rule", "")), "identity": identity["type"], "roles": list(result.get("roles", [])), "error": False}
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
                },
                session=(task or {}).get("id"),
            )
        return out

    def visible_tools(self, agent: str, identity: dict[str, Any], tools: list[str]) -> dict[str, Any]:
        identity = {"type": "user", "upn": str(identity.get("upn", "")), "oid": str(identity.get("oid", ""))} if identity.get("type") == "user" else {"type": "service"}
        if not self.revision:
            return {"tools": [], "error": "no governance rules are loaded (fail closed)", "revision": None}
        result, err, _ = self._eval(VISIBLE_QUERY, {"agent": agent, "identity": identity, "tools": tools})
        if err or not isinstance(result, list):
            return {"tools": [], "error": f"policy evaluation failed (fail closed): {err or 'unexpected result'}", "revision": self.revision}
        return {"tools": [str(t) for t in result], "revision": self.revision}
