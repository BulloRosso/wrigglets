"""Scanning of tool definitions with the Agent Governance Toolkit's MCPSecurityScanner (OWASP ASI04).

Every scan uses a fresh scanner with the rule set of the applied revision (governance/scanner.yaml). All definitions are
registered first, so the toolkit's cross-server checks (the same name on another upstream: impersonation; a name within
two edits of another upstream's tool: typosquatting) see every upstream. Upstreams that share actions by design
(name_sharing) are not reported against each other. Pinning (which definition is approved) is decided by the policy,
not here: this module only reports findings.
"""

from __future__ import annotations

import hashlib
import tempfile
import warnings
from pathlib import Path
from typing import Any

import yaml
from agent_os.mcp_security import MCPSecurityConfig, MCPSecurityScanner, load_mcp_security_config


def load_rules(text: str | None) -> tuple[MCPSecurityConfig, list[set[str]], str]:
    """Rule set from the YAML text (the toolkit's format plus name_sharing). Raises ValueError when invalid."""
    if not text:
        raise ValueError("no scanner rules (governance/scanner.yaml)")
    try:
        doc = yaml.safe_load(text)
    except yaml.YAMLError as e:
        raise ValueError(f"scanner.yaml: {e}") from e
    if not isinstance(doc, dict) or not isinstance(doc.get("detection_patterns"), dict):
        raise ValueError("scanner.yaml needs a detection_patterns section")
    import re

    for key, pats in doc["detection_patterns"].items():
        for p in pats if isinstance(pats, list) else [pats]:
            try:
                re.compile(str(p))
            except re.error as e:
                raise ValueError(f"scanner.yaml detection_patterns.{key}: {p!r} does not compile: {e}") from e
    groups = [set(map(str, g)) for g in doc.get("name_sharing", []) if isinstance(g, list)]
    with tempfile.NamedTemporaryFile("w", suffix=".yaml", delete=False, encoding="utf-8") as f:
        f.write(text)
        path = f.name
    try:
        cfg = load_mcp_security_config(path)
    finally:
        Path(path).unlink(missing_ok=True)
    return cfg, groups, hashlib.sha256(text.encode()).hexdigest()[:16]


def _shared(groups: list[set[str]], a: str, b: str) -> bool:
    return any(a in g and b in g for g in groups)


def scan(tools: list[dict[str, Any]], rules_text: str | None) -> dict[str, Any]:
    """tools: [{name: "<upstream>__<tool>", description, inputSchema}] → findings per tool name."""
    cfg, groups, ruleset = load_rules(rules_text)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        scanner = MCPSecurityScanner(config=cfg)
    parsed = []
    for t in tools:
        full = str(t.get("name", ""))
        upstream, _, short = full.partition("__")
        if not short:
            upstream, short = "unknown", full
        parsed.append((full, upstream, short, str(t.get("description") or ""), t.get("inputSchema") or None))
    for _full, upstream, short, desc, schema in parsed:
        scanner.register_tool(short, desc, schema, server_name=upstream)
    findings: dict[str, list[dict[str, Any]]] = {}
    for full, upstream, short, desc, schema in parsed:
        out = []
        for th in scanner.scan_tool(short, desc, schema, server_name=upstream):
            other = (th.details or {}).get("original_server") or (th.details or {}).get("similar_server")
            if th.threat_type.value == "cross_server_attack" and other and _shared(groups, upstream, str(other)):
                continue
            if th.threat_type.value == "rug_pull":
                continue  # pinning decides about changed definitions (durable pins, not this scanner's memory)
            out.append({"type": th.threat_type.value, "severity": th.severity.value, "message": th.message, "pattern": th.matched_pattern})
        findings[full] = out
    return {"ruleset": ruleset, "scanned": len(parsed), "flagged": sum(1 for v in findings.values() if v), "findings": findings}
