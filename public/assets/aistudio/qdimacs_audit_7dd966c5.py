#!/usr/bin/env python3
"""Strict structural audit for QDIMACS files emitted by Win-Policy Forge."""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class Audit:
    variables: int
    clauses: int
    quantified_variables: int
    quantifier_blocks: int
    max_literal: int


def audit_qdimacs_text(text: str) -> Audit:
    header: tuple[int, int] | None = None
    quantified: list[int] = []
    clauses: list[list[int]] = []
    current: list[int] = []
    seen_clause = False
    quantifier_started = False

    for line_no, raw in enumerate(text.splitlines(), 1):
        line = raw.strip()
        if not line or line.startswith("c"):
            continue
        parts = line.split()
        if parts[0] == "p":
            if header is not None or seen_clause or quantifier_started:
                raise ValueError(f"line {line_no}: misplaced/duplicate problem header")
            if len(parts) != 4 or parts[1] != "cnf":
                raise ValueError(f"line {line_no}: expected 'p cnf VARS CLAUSES'")
            header = (int(parts[2]), int(parts[3]))
            if header[0] < 0 or header[1] < 0:
                raise ValueError(f"line {line_no}: negative header count")
            continue

        if parts[0] in ("e", "a"):
            if header is None or seen_clause:
                raise ValueError(f"line {line_no}: quantifier outside prefix")
            quantifier_started = True
            if parts[-1] != "0":
                raise ValueError(f"line {line_no}: quantifier line must end in 0")
            block = [int(x) for x in parts[1:-1]]
            if not block:
                raise ValueError(f"line {line_no}: empty quantifier block")
            if any(v <= 0 for v in block):
                raise ValueError(f"line {line_no}: variables must be positive")
            quantified.extend(block)
            continue

        if header is None:
            raise ValueError(f"line {line_no}: content before problem header")
        seen_clause = True
        for token in parts:
            lit = int(token)
            if lit == 0:
                clauses.append(current)
                current = []
            else:
                if abs(lit) > header[0]:
                    raise ValueError(f"line {line_no}: literal {lit} exceeds declared variables")
                current.append(lit)

    if header is None:
        raise ValueError("missing problem header")
    if current:
        raise ValueError("last clause is missing terminating 0")
    variables, expected_clauses = header
    if len(clauses) != expected_clauses:
        raise ValueError(f"clause count mismatch: header={expected_clauses}, actual={len(clauses)}")
    if len(quantified) != variables:
        raise ValueError(f"quantifier coverage mismatch: header={variables}, quantified={len(quantified)}")
    if sorted(quantified) != list(range(1, variables + 1)):
        raise ValueError("each variable must be quantified exactly once")
    max_literal = max((abs(lit) for clause in clauses for lit in clause), default=0)
    return Audit(variables, len(clauses), len(quantified), sum(1 for x in text.splitlines() if x.strip().startswith(("e ", "a "))), max_literal)


def audit_qdimacs_file(path: str | Path) -> Audit:
    return audit_qdimacs_text(Path(path).read_text(encoding="ascii"))


def main() -> int:
    import argparse
    import json
    parser = argparse.ArgumentParser(description="Audit QDIMACS structure")
    parser.add_argument("formula", type=Path)
    parser.add_argument("--json", type=Path, help="optional JSON report output")
    args = parser.parse_args()
    result = audit_qdimacs_file(args.formula)
    payload = result.__dict__
    if args.json:
        args.json.parent.mkdir(parents=True, exist_ok=True)
        args.json.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(payload, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
