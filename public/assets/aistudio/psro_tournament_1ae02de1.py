#!/usr/bin/env python3
"""Build an empirical policy game from existing N-tuple snapshots and scripts."""
from __future__ import annotations

import argparse
import hashlib
import json
import random
import statistics
import math
import sys
from dataclasses import dataclass
from pathlib import Path

# Allow direct execution from the project root or this subdirectory.
PROJECT_ROOT = Path(__file__).resolve().parents[2]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from gravity_brain import X, O, W, H, CELL_COUNT, Position, NtupleModel, apply_move, choose_training_move
from train_ai import STYLES, scripted_move
from psro_meta import solve_zero_sum


@dataclass
class Policy:
    policy_id: str
    kind: str
    label: str
    path: str | None = None
    model: NtupleModel | None = None
    style: str | None = None
    sha256: str | None = None


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _default_model_paths() -> list[Path]:
    paths = [Path("models/gravity_ntuple.bin"), Path("models/league/champion.bin"),
             Path("models/league/previous.bin"), Path("models/league/psro/response_candidate.bin")]
    archive = Path("models/league/archive")
    if archive.exists():
        paths += sorted(archive.glob("*.bin"), key=lambda p: p.stat().st_mtime, reverse=True)[:4]
    return [p for p in paths if p.exists()]


def load_population(model_paths: list[Path], scripted_styles: list[str]) -> list[Policy]:
    population: list[Policy] = []
    seen_hashes: set[str] = set()
    for path in model_paths:
        if not path.exists():
            raise FileNotFoundError(path)
        digest = _sha256(path)
        if digest in seen_hashes:
            continue
        seen_hashes.add(digest)
        model = NtupleModel.load(path)
        policy_id = f"model_{digest[:12]}"
        population.append(Policy(policy_id, "model", path.name, str(path), model, sha256=digest))
    for style in scripted_styles:
        if style not in STYLES:
            raise ValueError(f"unknown scripted style: {style}")
        population.append(Policy(f"script_{style}", "scripted", f"scripted:{style}", style=style))
    if len(population) < 2:
        raise ValueError("PSRO requires at least two distinct policies")
    return population


def _move(policy: Policy, pos: Position, rng: random.Random) -> int:
    if policy.kind == "model":
        assert policy.model is not None
        return choose_training_move(pos, policy.model, rng, epsilon=0.0)
    assert policy.style is not None
    return scripted_move(pos, policy.style, rng)


def play_pair_game(row: Policy, column: Policy, row_side: int, seed: int) -> tuple[float, int]:
    rng = random.Random(seed)
    pos = Position(0, 0, (0,) * W, X, 0, 0)
    while not pos.winner and pos.ply < CELL_COUNT:
        active = row if pos.side == row_side else column
        move = _move(active, pos, rng)
        pos = apply_move(pos, move)
    if not pos.winner:
        score = 0.5
    elif pos.winner == row_side:
        score = 1.0
    else:
        score = 0.0
    return score, pos.ply


def build_payoff_matrix(population: list[Policy], games_per_pair: int = 4,
                        seed: int = 20261128) -> tuple[list[list[float]], list[dict]]:
    if games_per_pair < 2:
        raise ValueError("games_per_pair must be at least 2 so each side is tested")
    if games_per_pair % 2:
        games_per_pair += 1
    n = len(population)
    matrix = [[0.5 for _ in range(n)] for _ in range(n)]
    results: list[dict] = []
    pair_no = 0
    for i in range(n):
        for j in range(i + 1, n):
            scores: list[float] = []
            plies_total = 0
            for game_no in range(games_per_pair):
                row_side = X if game_no % 2 == 0 else O
                score, plies = play_pair_game(
                    population[i], population[j], row_side,
                    seed + pair_no * 100_003 + game_no * 7_919,
                )
                scores.append(score)
                plies_total += plies
            estimate = sum(scores) / len(scores)
            standard_error = (statistics.stdev(scores) / math.sqrt(len(scores))) if len(scores) > 1 else 0.0
            interval = [max(0.0, estimate - 1.96 * standard_error),
                        min(1.0, estimate + 1.96 * standard_error)]
            matrix[i][j] = estimate
            matrix[j][i] = 1.0 - estimate
            results.append({
                "row": population[i].policy_id,
                "column": population[j].policy_id,
                "games": games_per_pair,
                "row_score": estimate,
                "row_score_standard_error": standard_error,
                "row_score_normal_95_interval": interval,
                "row_wins": sum(s == 1.0 for s in scores),
                "column_wins": sum(s == 0.0 for s in scores),
                "draws": sum(s == 0.5 for s in scores),
                "average_plies": plies_total / games_per_pair,
            })
            pair_no += 1
    return matrix, results


def run(args: argparse.Namespace) -> dict:
    model_paths = args.model or _default_model_paths()
    styles = [] if args.no_scripted else [x.strip() for x in args.scripted.split(",") if x.strip()]
    population = load_population(model_paths, styles)
    matrix, pair_results = build_payoff_matrix(population, args.games_per_pair, args.seed)
    meta = solve_zero_sum(matrix, args.meta_iterations)
    snapshot = {
        "schema": "connect5-psro-restricted-game-v1",
        "description": "Empirical zero-sum policy game; values are row player's match points.",
        "population": [
            {"id": p.policy_id, "kind": p.kind, "label": p.label,
             "path": p.path, "style": p.style, "sha256": p.sha256}
            for p in population
        ],
        "payoff_matrix": matrix,
        "pair_results": pair_results,
        "row_strategy": list(meta.row_strategy),
        "column_strategy": list(meta.column_strategy),
        "restricted_game_value": meta.value,
        "row_best_response_value": meta.row_best_response,
        "column_best_response_value": meta.column_best_response,
        "restricted_exploitability_gap": meta.exploitability_gap,
        "meta_iterations": meta.iterations,
        "games_per_pair": args.games_per_pair if args.games_per_pair % 2 == 0 else args.games_per_pair + 1,
        "seed": args.seed,
        "warning": "This is exploitability only within the measured population. It is not full-game exploitability or evidence of human win rate. Pair estimates have sampling uncertainty; inspect each pair's standard error and interval, especially with few games.",
    }
    out = args.out
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({k: snapshot[k] for k in (
        "restricted_game_value", "row_strategy", "column_strategy",
        "restricted_exploitability_gap", "games_per_pair", "warning")}, indent=2))
    print(f"Saved PSRO snapshot: {out}")
    return snapshot


def main() -> None:
    parser = argparse.ArgumentParser(description="Evaluate a policy population and compute its PSRO meta-strategy")
    parser.add_argument("--model", type=Path, nargs="*", default=None,
                        help="model checkpoint paths; defaults to available champion snapshots")
    parser.add_argument("--scripted", default=",".join(STYLES), help="comma-separated scripted styles")
    parser.add_argument("--no-scripted", action="store_true")
    parser.add_argument("--games-per-pair", type=int, default=4)
    parser.add_argument("--meta-iterations", type=int, default=100_000)
    parser.add_argument("--seed", type=int, default=20261128)
    parser.add_argument("--out", type=Path, default=Path("models/league/psro/psro_meta.json"))
    args = parser.parse_args()
    if args.games_per_pair < 2:
        parser.error("--games-per-pair must be at least 2")
    run(args)


if __name__ == "__main__":
    main()
