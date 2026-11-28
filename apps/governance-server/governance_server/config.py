"""Settings from the environment (set by the extension manifest, apps/admin-server/src/governance/manifest.ts)."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class Settings:
    port: int
    data_dir: Path
    opa_bin: str
    opa_addr: str
    decide_token: str
    admin_token: str
    ledger_key: bytes
    ledger_max_bytes: int

    @staticmethod
    def from_env() -> "Settings":
        def need(name: str) -> str:
            v = os.environ.get(name, "")
            if len(v) < 16:
                raise SystemExit(f"{name} is required (at least 16 characters)")
            return v

        return Settings(
            port=int(os.environ.get("PORT", "7900")),
            data_dir=Path(os.environ.get("DATA_DIR", "/data")),
            opa_bin=os.environ.get("OPA_BIN", "/usr/local/bin/opa"),
            opa_addr=os.environ.get("OPA_ADDR", "127.0.0.1:8181"),
            decide_token=need("DECIDE_TOKEN"),
            admin_token=need("ADMIN_TOKEN"),
            ledger_key=need("LEDGER_KEY").encode(),
            ledger_max_bytes=int(os.environ.get("LEDGER_MAX_BYTES", str(10 * 1024 * 1024))),
        )
