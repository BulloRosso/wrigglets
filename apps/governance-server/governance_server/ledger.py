"""The audit ledger: every decision, rule change and mode switch, hash-chained and signed.

Built on Agent Mesh's audit trail (agentmesh.governance.audit / audit_backends): each line of the JSON-lines file is a
SignedAuditEntry with a SHA-256 content hash, the hash of the previous line and an HMAC signature. HashChainVerifier
checks the whole file; one changed, removed or inserted line breaks the chain. Recent entries are also kept in memory
for queries from the admin console.
"""

from __future__ import annotations

import json
import threading
from collections import deque
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from agentmesh.governance.audit import AuditEntry
from agentmesh.governance.audit_backends import FileAuditSink, HashChainVerifier

RECENT = 5000


def agent_ref(agent_id: str) -> str:
    """How an agent appears in the ledger's agent_did field (until the trust registry gives agents DIDs)."""
    return f"agent:{agent_id}"


class Ledger:
    def __init__(self, directory: Path, key: bytes, max_bytes: int) -> None:
        directory.mkdir(parents=True, exist_ok=True)
        self.path = directory / "ledger.jsonl"
        self._key = key
        self._sink = FileAuditSink(self.path, key, max_file_size=max_bytes)
        self._recent: deque[dict[str, Any]] = deque(maxlen=RECENT)
        self._lock = threading.Lock()
        self._load_recent()

    def _load_recent(self) -> None:
        if not self.path.exists():
            return
        with open(self.path, encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if line:
                    try:
                        self._recent.append(json.loads(line))
                    except json.JSONDecodeError:
                        continue

    def write(
        self,
        *,
        event_type: str,
        agent: str,
        action: str,
        outcome: str,
        resource: str | None = None,
        decision: str | None = None,
        rule: str | None = None,
        data: dict[str, Any] | None = None,
        session: str | None = None,
    ) -> dict[str, Any]:
        entry = AuditEntry(
            event_type=event_type,
            agent_did=agent_ref(agent) if agent and not agent.startswith(("agent:", "did:", "person:", "system")) else (agent or "system"),
            action=action,
            resource=resource,
            outcome=outcome,
            policy_decision=decision,
            matched_rule=rule or None,
            data=data or {},
            session_id=session,
        )
        with self._lock:
            self._sink.write(entry)
            stored = self._last_line()  # as written: with content hash, chain link and signature
            self._recent.append(stored)
            return stored

    def _last_line(self) -> dict[str, Any]:
        with open(self.path, "rb") as fh:
            size = fh.seek(0, 2)
            fh.seek(max(0, size - 65536))
            lines = [ln for ln in fh.read().decode("utf-8", "replace").splitlines() if ln.strip()]
        return json.loads(lines[-1])

    def query(
        self,
        *,
        limit: int = 200,
        agent: str | None = None,
        outcome: str | None = None,
        event_type: str | None = None,
        since: str | None = None,
        text: str | None = None,
    ) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        needle = text.lower() if text else None
        ref = agent_ref(agent) if agent else None
        with self._lock:
            items = list(self._recent)
        for e in reversed(items):
            if ref and e.get("agent_did") != ref:
                continue
            if outcome and e.get("outcome") != outcome:
                continue
            if event_type and e.get("event_type") != event_type:
                continue
            if since and str(e.get("timestamp", "")) < since:
                continue
            if needle and needle not in json.dumps(e).lower():
                continue
            out.append(e)
            if len(out) >= limit:
                break
        return out

    def verify(self) -> dict[str, Any]:
        if not self.path.exists():
            return {"valid": True, "entries": 0, "errors": [], "file": self.path.name, "rotated": self._rotated()}
        with self._lock:
            valid, errors = HashChainVerifier().verify_file(self.path, self._key)
            entries = sum(1 for ln in open(self.path, encoding="utf-8") if ln.strip())
        return {"valid": valid, "entries": entries, "errors": errors[:20], "file": self.path.name, "rotated": self._rotated()}

    def _rotated(self) -> list[str]:
        return sorted(p.name for p in self.path.parent.glob("ledger.*.jsonl"))

    def stats(self, hours: int = 24) -> dict[str, Any]:
        since = (datetime.now(timezone.utc) - timedelta(hours=hours)).isoformat()
        counts: dict[str, int] = {}
        by_agent: dict[str, dict[str, int]] = {}
        with self._lock:
            items = list(self._recent)
        for e in items:
            if str(e.get("timestamp", "")) < since or e.get("event_type") not in ("policy_evaluation", "policy_violation"):
                continue
            o = str(e.get("outcome"))
            counts[o] = counts.get(o, 0) + 1
            a = str(e.get("agent_did", "")).removeprefix("agent:")
            by_agent.setdefault(a, {})
            by_agent[a][o] = by_agent[a].get(o, 0) + 1
        return {"hours": hours, "outcomes": counts, "agents": by_agent}
