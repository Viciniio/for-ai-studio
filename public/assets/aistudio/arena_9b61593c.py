#!/usr/bin/env python3
"""Paired-colour evaluation of the current learned player against tactical styles."""
from __future__ import annotations
import argparse
import csv
import random
import time
from pathlib import Path

from gravity_brain import X, O, W, H, Position, NtupleModel, apply_move, legal_columns, choose_move
from train_ai import STYLES, scripted_move


def play_one(model: NtupleModel, style: str, model_side: int, seed: int,
             budget: float = 5.5) -> tuple[int, int, float]:
    rng = random.Random(seed)
    pos = Position(0, 0, (0,) * W, X, 0, 0)
    elapsed = 0.0
    ai_moves = 0
    while not pos.winner and pos.ply < W * H:
        side = pos.side
        if side == model_side:
            result = choose_move(pos, model, budget)
            col = result["move"]
            elapsed += result["thinkingMs"]
            ai_moves += 1
        else:
            col = scripted_move(pos, style, rng)
        if col not in legal_columns(pos):
            raise RuntimeError(f"Illegal move returned: {col}")
        pos = apply_move(pos, col)
    return pos.winner, pos.ply, elapsed, ai_moves


def run(model_path: Path, games_per_style: int, budget: float, seed: int, out_csv: Path) -> None:
    model = NtupleModel.load(model_path)
    if not model.trained:
        print("WARNING: model has no trained games; this measures the fallback policy.")
    out_csv.parent.mkdir(parents=True, exist_ok=True)
    rows = []
    for style_no, style in enumerate(STYLES):
        mw = ow = draws = plies = 0
        ai_ms = 0.0
        ai_moves = 0
        for i in range(games_per_style):
            model_side = X if i % 2 == 0 else O
            winner, nplies, elapsed, n_ai_moves = play_one(
                model, style, model_side, seed + style_no * 100000 + i, budget)
            plies += nplies
            ai_ms += elapsed
            ai_moves += n_ai_moves
            if winner == 0:
                draws += 1
            elif winner == model_side:
                mw += 1
            else:
                ow += 1
        n = max(1, games_per_style)
        score = (mw + 0.5 * draws) / n
        row = {
            "opponent": style,
            "games": games_per_style,
            "model_wins": mw,
            "opponent_wins": ow,
            "draws": draws,
            "model_score": round(score, 4),
            "average_game_plies": round(plies / n, 2),
            "average_ai_move_ms": round(ai_ms / max(1, ai_moves), 2),
        }
        rows.append(row)
        print(row, flush=True)
    with out_csv.open("w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=list(rows[0]))
        writer.writeheader()
        writer.writerows(rows)
    total_games = sum(r["games"] for r in rows)
    total_points = sum(r["model_wins"] + 0.5 * r["draws"] for r in rows)
    print(f"TOTAL games={total_games} score={total_points/max(1,total_games):.3f} "
          f"training_games={model.trained_games}; results={out_csv}")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", type=Path, default=Path("models/gravity_ntuple.bin"))
    ap.add_argument("--games", type=int, default=4, help="games per opponent style; alternates X/O")
    ap.add_argument("--budget", type=float, default=1.0)
    ap.add_argument("--seed", type=int, default=20261125)
    ap.add_argument("--output", type=Path, default=Path("models/league/arena_results.csv"))
    args = ap.parse_args()
    if args.games < 2:
        ap.error("--games must be at least 2")
    run(args.model, args.games, args.budget, args.seed, args.output)


if __name__ == "__main__":
    main()
