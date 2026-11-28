"""The OPA server next to the gate.

Agent Mesh's OPA evaluator has a local mode that starts `opa eval` once per decision; the gate uses its remote mode
instead, against one OPA server that this process starts on the loopback interface and keeps loaded with the rules of
the applied revision (ADR-0055). Nothing outside the container can reach it.
"""

from __future__ import annotations

import json
import logging
import shutil
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

log = logging.getLogger("governance.opa")


class OpaRuntime:
    def __init__(self, opa_bin: str, addr: str) -> None:
        self.opa_bin = opa_bin
        self.addr = addr
        self.url = f"http://{addr}"
        self._proc: subprocess.Popen[bytes] | None = None
        self._policies: set[str] = set()

    # ------------------------------------------------------------------ process

    def start(self, timeout_s: float = 20.0) -> None:
        self._proc = subprocess.Popen(  # noqa: S603 - pinned binary from the image, fixed arguments
            [self.opa_bin, "run", "--server", "--addr", self.addr, "--log-level", "error", "--skip-version-check"],
        )
        deadline = time.monotonic() + timeout_s
        while time.monotonic() < deadline:
            if self.healthy():
                log.info("opa server ready on %s", self.addr)
                return
            if self._proc.poll() is not None:
                raise RuntimeError(f"opa exited with code {self._proc.returncode}")
            time.sleep(0.2)
        raise RuntimeError("opa did not become ready")

    def stop(self) -> None:
        if self._proc and self._proc.poll() is None:
            self._proc.terminate()
            try:
                self._proc.wait(5)
            except subprocess.TimeoutExpired:
                self._proc.kill()

    def healthy(self) -> bool:
        try:
            with urllib.request.urlopen(f"{self.url}/health", timeout=1) as r:  # noqa: S310 - loopback
                return r.status == 200
        except (urllib.error.URLError, OSError):
            return False

    # ------------------------------------------------------------------ loading

    def _request(self, method: str, path: str, body: bytes | None, content_type: str) -> Any:
        req = urllib.request.Request(f"{self.url}{path}", data=body, method=method, headers={"Content-Type": content_type})  # noqa: S310
        try:
            with urllib.request.urlopen(req, timeout=10) as r:  # noqa: S310 - loopback
                raw = r.read()
                return json.loads(raw) if raw else {}
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")
            raise ValueError(f"OPA {method} {path}: HTTP {e.code}: {detail[:800]}") from e

    def load(self, policies: dict[str, str], data: dict[str, Any]) -> None:
        """Replaces every loaded policy module and the data document `data.bundle`."""
        # data first: policies are compiled against it
        self._request("PUT", "/v1/data/bundle", json.dumps(data).encode(), "application/json")
        wanted = {self._policy_id(p) for p in policies}
        # OPA compiles each module on upload against the modules already loaded: a module that uses another one (tools
        # uses access) fails until that one is there. Upload in passes until every module is in or no pass makes progress.
        pending = dict(policies)
        while pending:
            failed: dict[str, str] = {}
            last: ValueError | None = None
            for name, text in pending.items():
                try:
                    self._request("PUT", f"/v1/policies/{self._policy_id(name)}", text.encode(), "text/plain")
                except ValueError as e:
                    failed[name] = text
                    last = e
            if len(failed) == len(pending):
                raise last  # type: ignore[misc]  # no progress: a real compile error
            pending = failed
        for stale in self._policies - wanted:
            try:
                self._request("DELETE", f"/v1/policies/{stale}", None, "text/plain")
            except ValueError as e:
                log.warning("could not remove policy %s: %s", stale, e)
        self._policies = wanted

    @staticmethod
    def _policy_id(name: str) -> str:
        return name.replace("/", "_").replace(".", "_")

    # ------------------------------------------------------------------ offline evaluation (never touches the live server)

    def eval_offline(self, policies: dict[str, str], data: dict[str, Any], query: str, input_data: dict[str, Any]) -> Any:
        """One `opa eval` process with candidate rules: used for "what would change" without affecting live decisions."""
        with tempfile.TemporaryDirectory(prefix="gov-replay-") as tmp:
            root = Path(tmp)
            for i, (name, text) in enumerate(policies.items()):
                (root / f"p{i}_{self._policy_id(name)}.rego").write_text(text, encoding="utf-8")
            (root / "data.json").write_text(json.dumps({"bundle": data}), encoding="utf-8")
            (root / "input.json").write_text(json.dumps(input_data), encoding="utf-8")
            args = [self.opa_bin, "eval", "--format", "json", "--input", str(root / "input.json")]
            for f in sorted(root.glob("*.rego")):
                args += ["--data", str(f)]
            args += ["--data", str(root / "data.json"), query]
            r = subprocess.run(args, capture_output=True, text=True, timeout=60)  # noqa: S603 - pinned binary, fixed arguments
            if r.returncode != 0:
                raise ValueError((r.stderr or r.stdout).replace(str(root) + "/", "").strip()[:2000])
            out = json.loads(r.stdout).get("result") or []
            return out[0]["expressions"][0]["value"] if out else None

    # ------------------------------------------------------------------ validation (opa check + opa test)

    def validate(self, policies: dict[str, str]) -> dict[str, Any]:
        """`opa check --strict` and `opa test` on a set of Rego files (tests are the `*_test.rego` files)."""
        with tempfile.TemporaryDirectory(prefix="gov-validate-") as tmp:
            root = Path(tmp)
            for name, text in policies.items():
                if ".." in Path(name).parts or Path(name).is_absolute():
                    return {"ok": False, "errors": [{"path": name, "message": "invalid file name"}]}
                f = root / name
                f.parent.mkdir(parents=True, exist_ok=True)
                f.write_text(text, encoding="utf-8")
            errors: list[dict[str, str]] = []
            check = subprocess.run([self.opa_bin, "check", "--strict", str(root)], capture_output=True, text=True, timeout=60)  # noqa: S603
            if check.returncode != 0:
                errors.append({"path": "opa check", "message": (check.stderr or check.stdout).replace(str(root) + "/", "").strip()[:4000]})
            test = subprocess.run([self.opa_bin, "test", str(root), "--format", "json"], capture_output=True, text=True, timeout=120)  # noqa: S603
            passed = failed = 0
            if test.stdout.strip().startswith("["):
                for r in json.loads(test.stdout):
                    if r.get("fail") or r.get("error"):
                        failed += 1
                        errors.append({"path": f"{r.get('package', '')}.{r.get('name', '')}", "message": "test failed" if r.get("fail") else str(r.get("error"))[:500]})
                    else:
                        passed += 1
            elif test.returncode != 0:
                errors.append({"path": "opa test", "message": (test.stderr or test.stdout).replace(str(root) + "/", "").strip()[:4000]})
            return {"ok": not errors, "errors": errors, "tests": {"passed": passed, "failed": failed}}


def find_opa(preferred: str) -> str:
    if Path(preferred).exists():
        return preferred
    found = shutil.which("opa")
    if not found:
        raise SystemExit(f"OPA binary not found at {preferred} or on PATH")
    return found
