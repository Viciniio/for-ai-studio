#!/usr/bin/env python3
"""Run iterative PSRO restricted-game evaluation and separate response training."""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[2]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from psro_tournament import _default_model_paths, run as run_tournament
from train_psro_response import train_response


def run_cycle(args: argparse.Namespace) -> dict:
    output_dir: Path = args.output_dir
    output_dir.mkdir(parents=True, exist_ok=True)
    model_paths = list(args.model) if args.model else _default_model_paths()
    if not model_paths:
        raise ValueError("no initial model checkpoint was found")
    styles = [item.strip() for item in args.scripted.split(",") if item.strip()]
    if not styles:
        raise ValueError("at least one scripted opponent style is required")

    rounds: list[dict] = []
    for index in range(1, args.rounds + 1):
        tag = f"round_{index:03d}"
        meta_path = output_dir / f"{tag}_meta.json"
        candidate_path = output_dir / f"{tag}_response.bin"

        tournament_args = argparse.Namespace(
            model=model_paths,
            no_scripted=False,
            scripted=",".join(styles),
            games_per_pair=args.games_per_pair,
            meta_iterations=args.meta_iterations,
            seed=args.seed + index * 1_000_003,
            out=meta_path,
        )
        snapshot = run_tournament(tournament_args)
        report = train_response(
            meta_path=meta_path,
            init_path=args.init_model,
            out_path=candidate_path,
            games=args.response_games,
            seed=args.seed + index * 7_919,
            alpha=args.alpha,
            epsilon=args.epsilon,
            save_every=args.save_every,
        )

        candidate_added = candidate_path.exists()
        if candidate_added:
            model_paths.append(candidate_path.resolve())
        rounds.append({
            "round": index,
            "meta_snapshot": str(meta_path),
            "candidate": str(candidate_path),
            "restricted_game_value": snapshot["restricted_game_value"],
            "restricted_exploitability_gap": snapshot["restricted_exploitability_gap"],
            "response_score": report["score"],
            "response_wins": report["wins"],
            "response_losses": report["losses"],
            "response_draws": report["draws"],
            "candidate_added_to_next_population": candidate_added,
        })

    summary = {
        "schema": "connect5-psro-iterative-cycle-v1",
        "rounds_requested": args.rounds,
        "rounds_completed": len(rounds),
        "initial_model": str(args.init_model),
        "final_population_models": [str(x) for x in model_paths],
        "rounds": rounds,
        "promotion": "NOT_PROMOTED; all generated policies remain research candidates",
        "warning": "Restricted-population optimization only. No claim of full-game exploitability or human win rate.",
    }
    summary_path = output_dir / "cycle_summary.json"
    summary_path.write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return summary


def main() -> None:
    parser = argparse.ArgumentParser(description="Iterative PSRO policy-space response cycle")
    parser.add_argument("--rounds", type=int, default=2)
    parser.add_argument("--model", type=Path, nargs="*", default=None,
                        help="initial model paths; defaults to available model snapshots")
    parser.add_argument("--init-model", type=Path, default=Path("models/gravity_ntuple.bin"))
    parser.add_argument("--scripted", default="attacker,defender,resource,counter,chaos")
    parser.add_argument("--games-per-pair", type=int, default=20)
    parser.add_argument("--response-games", type=int, default=1000)
    parser.add_argument("--meta-iterations", type=int, default=100_000)
    parser.add_argument("--seed", type=int, default=20261128)
    parser.add_argument("--alpha", type=float, default=0.0003)
    parser.add_argument("--epsilon", type=float, default=0.10)
    parser.add_argument("--save-every", type=int, default=25)
    parser.add_argument("--output-dir", type=Path, default=Path("models/league/psro"))
    args = parser.parse_args()
    if args.rounds < 1 or args.games_per_pair < 2 or args.response_games < 1:
        parser.error("rounds/response-games must be positive and games-per-pair must be at least 2")
    if args.save_every < 1:
        parser.error("save-every must be positive")
    if not args.init_model.exists():
        parser.error(f"initial model does not exist: {args.init_model}")
    run_cycle(args)


if __name__ == "__main__":
    main()
