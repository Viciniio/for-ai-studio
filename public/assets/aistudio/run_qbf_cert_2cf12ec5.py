#!/usr/bin/env python3
"""Run DepQBF and QBFcert on a generated QDIMACS instance.

The toolchain is external. This script does not pretend that formula generation
or a timeout is a proof. QBF truth is read from DepQBF's documented exit code:
10=True, 20=False, anything else=unknown/failed.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path


def locate_tool(home: Path, rel: str, env_name: str) -> Path:
    override = os.environ.get(env_name)
    candidate = Path(override) if override else home / rel
    if candidate.exists():
        return candidate.resolve()
    found = shutil.which(Path(rel).name)
    if found:
        return Path(found).resolve()
    raise FileNotFoundError(
        f"Cannot find {rel}. Set {env_name} or pass --qbfcert-home with the QBFcert package directory."
    )


def run_capture(command: list[str], timeout: float, cwd: Path | None = None) -> tuple[int | None, str, float]:
    started = time.perf_counter()
    try:
        proc = subprocess.run(command, cwd=cwd, capture_output=True, text=True,
                              encoding="utf-8", errors="replace", timeout=timeout)
        elapsed = time.perf_counter() - started
        return proc.returncode, (proc.stdout or "") + (proc.stderr or ""), elapsed
    except subprocess.TimeoutExpired as exc:
        elapsed = time.perf_counter() - started
        out = exc.stdout or ""
        err = exc.stderr or ""
        if isinstance(out, bytes):
            out = out.decode("utf-8", "replace")
        if isinstance(err, bytes):
            err = err.decode("utf-8", "replace")
        return None, str(out) + str(err) + f"\nTIMEOUT after {timeout} seconds\n", elapsed


def main() -> int:
    parser = argparse.ArgumentParser(description="Solve and certify a Win-Policy Forge QDIMACS instance")
    parser.add_argument("formula", type=Path, help="input QDIMACS file")
    parser.add_argument("--qbfcert-home", type=Path,
                        default=Path(os.environ.get("QBF_CERT_HOME", "")) if os.environ.get("QBF_CERT_HOME") else None,
                        help="root directory containing qbfcert.sh and depqbf/depqbf")
    parser.add_argument("--timeout", type=float, default=300.0, help="timeout per solver/certificate stage")
    parser.add_argument("--out", type=Path, default=Path("artifacts/qbf_run"))
    args = parser.parse_args()

    if args.timeout <= 0:
        parser.error("--timeout must be positive")
    formula = args.formula.resolve()
    if not formula.is_file():
        parser.error(f"formula not found: {formula}")

    home = args.qbfcert_home
    if home is None:
        parser.error("pass --qbfcert-home or set QBF_CERT_HOME")
    home = home.resolve()
    depqbf = locate_tool(home, "depqbf/depqbf", "DEPQBF_BIN")
    qbfcert = locate_tool(home, "qbfcert.sh", "QBF_CERT_SCRIPT")
    bash = shutil.which("bash")
    if bash is None:
        parser.error("bash is required; use WSL or a Linux environment for the official QBFcert package")

    out = args.out.resolve()
    out.mkdir(parents=True, exist_ok=True)
    keep = out / "certificate_artifacts"
    keep.mkdir(parents=True, exist_ok=True)

    truth_code, truth_log, truth_seconds = run_capture([str(depqbf), str(formula)], args.timeout)
    if truth_code == 10:
        truth = "TRUE"
        certificate_kind = "SKOLEM_COMPUTER_STRATEGY"
    elif truth_code == 20:
        truth = "FALSE"
        certificate_kind = "HERBRAND_OPPONENT_COUNTERSTRATEGY"
    else:
        truth = "UNKNOWN"
        certificate_kind = "NONE"

    (out / "depqbf.log").write_text(truth_log, encoding="utf-8")
    report = {
        "formula": str(formula),
        "solver": str(depqbf),
        "solver_exit_code": truth_code,
        "qbf_truth": truth,
        "expected_certificate_kind": certificate_kind,
        "solver_seconds": round(truth_seconds, 3),
        "certificate_status": "NOT_RUN",
        "certificate_seconds": None,
        "artifact_directory": str(keep),
        "warning": "A timeout or non-10/20 exit code is UNKNOWN, never a win/loss proof.",
    }

    if truth_code in (10, 20):
        cert_code, cert_log, cert_seconds = run_capture(
            [str(bash), str(qbfcert), f"--Keep={keep}", str(formula)], args.timeout, cwd=home
        )
        (out / "qbfcert.log").write_text(cert_log, encoding="utf-8")
        upper = cert_log.upper()
        if "INVALID" in upper:
            cert_status = "INVALID"
        elif "VALID" in upper:
            cert_status = "VALID"
        elif cert_code is None:
            cert_status = "TIMEOUT"
        else:
            cert_status = "ERROR"
        report.update({
            "certificate_status": cert_status,
            "certificate_exit_code": cert_code,
            "certificate_seconds": round(cert_seconds, 3),
        })
        if cert_status != "VALID":
            report["warning"] += " Certificate extraction/validation did not finish successfully."
    else:
        report["warning"] += " Certificate extraction was skipped because DepQBF did not decide the formula."

    (out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False, indent=2))
    if truth_code not in (10, 20):
        return 2
    if report["certificate_status"] != "VALID":
        return 3
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
