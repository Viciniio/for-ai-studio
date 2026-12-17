#!/usr/bin/env python3
"""Deeper gravity-aware adversarial search for the V16 live engine.

This module adds iterative-deepening negamax alpha-beta search, a bound-aware
transposition table, history/killer move ordering, and a narrow tactical
quiescence extension for forced blocks and immediate double threats.
The trained N-tuple model remains an evaluator; this does not claim a full-game
mathematical solution.
"""
from __future__ import annotations

import time
from typing import Optional

from gravity_brain import (
    X, O, W, H, CELL_COUNT, Position, NtupleModel,
    apply_move, legal_columns, winning_columns,
    strategic_heuristic, _result,
)

MATE_SCORE = 10_000.0
EXACT, LOWER, UPPER = 0, 1, 2
MAX_PLY = CELL_COUNT + 4


class _SearchTimeout(Exception):
    """Raised to unwind an incomplete iterative-deepening iteration."""


def _opponent(player: int) -> int:
    return O if player == X else X


def _evaluate_for_side(pos: Position, model: NtupleModel) -> float:
    """Antisymmetric, side-to-move evaluation in [-0.97, 0.97]."""
    if pos.ply >= CELL_COUNT:
        return 0.0
    side = pos.side
    other = _opponent(side)
    learned = 0.5 * (model.value(pos, side) - model.value(pos, other))
    prior = 0.5 * (strategic_heuristic(pos, side) -
                   strategic_heuristic(pos, other))

    # The bundled checkpoint has only 665 recorded training games. Keep its
    # prediction deliberately subordinate until it has materially more data.
    learned_share = 0.25 if model.trained_games < 5_000 else 0.45
    value = learned_share * learned + (1.0 - learned_share) * prior
    return max(-0.97, min(0.97, value))


def choose_move(pos: Position, model: NtupleModel,
                time_budget: float = 5.5, max_depth: int = 12) -> dict:
    """Choose a move with iterative-deepening minimax and exact tactical guards."""
    started = time.perf_counter()
    legal = legal_columns(pos)
    if not legal:
        raise ValueError("لا توجد نقلات قانونية")

    side = pos.side
    other = _opponent(side)
    own_wins = winning_columns(pos, side)
    if own_wins:
        col = min(own_wins, key=lambda c: (abs(c - 4), c))
        return _result(pos, apply_move(pos, col), col, 1.0, started, 1,
                       "immediate-win", "فوز مباشر")

    opponent_wins = winning_columns(pos, other)
    if len(opponent_wins) == 1:
        col = opponent_wins[0]
        return _result(pos, apply_move(pos, col), col, 0.92, started, 1,
                       "immediate-block", "صدّ فوز مباشر")

    budget = max(0.05, min(5.5, float(time_budget)))
    deadline = started + budget
    nodes = 0
    leaves = 0
    qnodes = 0
    tt: dict[tuple[int, int, int, int], tuple[int, float, int, int]] = {}
    eval_cache: dict[tuple[int, int, int], float] = {}
    killers: list[list[Optional[int]]] = [[None, None] for _ in range(MAX_PLY)]
    history = [[0] * W for _ in range(2)]

    def evaluate(p: Position) -> float:
        key = (p.x, p.o, p.side)
        cached = eval_cache.get(key)
        if cached is not None:
            return cached
        value = _evaluate_for_side(p, model)
        eval_cache[key] = value
        return value

    def check_clock() -> None:
        if time.perf_counter() >= deadline:
            raise _SearchTimeout

    def search(p: Position, depth: int, alpha: float, beta: float,
               ply: int, extension_left: int) -> tuple[float, Optional[int]]:
        nonlocal nodes, leaves, qnodes
        nodes += 1
        # Check often enough to honour the GUI move budget without paying a clock
        # query at every node. Maximum overshoot is bounded by a small batch.
        if (nodes & 15) == 0:
            check_clock()

        if p.winner:
            return -MATE_SCORE + ply, None
        if p.ply >= CELL_COUNT:
            return 0.0, None

        mover = p.side
        defender = _opponent(mover)
        direct_wins = winning_columns(p, mover)
        if direct_wins:
            return MATE_SCORE - ply, direct_wins[0]

        enemy_wins = winning_columns(p, defender)
        if len(enemy_wins) >= 2:
            # Two different winning landing columns cannot both be blocked.
            return -MATE_SCORE + ply + 2, None
        forced_block = enemy_wins[0] if len(enemy_wins) == 1 else None

        if depth <= 0:
            if forced_block is not None and extension_left > 0:
                moves = [forced_block]
                qnodes += 1
            elif extension_left > 0:
                # Quiescence only follows a forcing move: creating two distinct
                # immediate winning drops while not allowing an immediate reply win.
                moves = []
                for col in legal_columns(p):
                    after = apply_move(p, col)
                    if after.winner == mover:
                        return MATE_SCORE - (ply + 1), col
                    if winning_columns(after, defender):
                        continue
                    if len(winning_columns(after, mover)) >= 2:
                        moves.append(col)
                if not moves:
                    leaves += 1
                    return evaluate(p), None
                qnodes += 1
            else:
                leaves += 1
                return evaluate(p), None
        else:
            moves = [forced_block] if forced_block is not None else legal_columns(p)

        if not moves:
            return 0.0, None

        # A board is uniquely determined by its two bitboards and side to move;
        # extension budget is also part of the key because it changes q-search.
        key = (p.x, p.o, mover, extension_left)
        entry = tt.get(key)
        tt_move: Optional[int] = None
        if entry is not None:
            stored_depth, stored_score, flag, stored_move = entry
            tt_move = stored_move
            if stored_depth >= depth:
                if flag == EXACT:
                    return stored_score, stored_move
                if flag == LOWER:
                    alpha = max(alpha, stored_score)
                elif flag == UPPER:
                    beta = min(beta, stored_score)
                if alpha >= beta:
                    return stored_score, stored_move

        original_alpha, original_beta = alpha, beta
        side_index = 0 if mover == X else 1
        k0, k1 = killers[min(ply, MAX_PLY - 1)]
        ordered: list[tuple[float, int, Position]] = []
        for col in moves:
            after = apply_move(p, col)
            if after.winner == mover:
                order = MATE_SCORE
            else:
                immediate_reply_wins = winning_columns(after, defender)
                if immediate_reply_wins:
                    order = -MATE_SCORE - 80.0 * len(immediate_reply_wins)
                else:
                    own_forks = len(winning_columns(after, mover))
                    order = (
                        0.10 * strategic_heuristic(after, mover)
                        + 0.025 * own_forks
                        + 0.003 * (4 - abs(col - 4))
                    )
            if col == tt_move:
                order += 100_000.0
            if col == k0:
                order += 0.02
            elif col == k1:
                order += 0.01
            order += history[side_index][col] * 0.000001
            ordered.append((order, col, after))
        ordered.sort(key=lambda item: item[0], reverse=True)

        best_score = -float("inf")
        best_move = moves[0]
        for _, col, after in ordered:
            next_depth = depth - 1
            next_extension = extension_left
            if depth <= 0:
                next_depth = 0
                next_extension = extension_left - 1

            child_score, _ = search(
                after, next_depth, -beta, -alpha, ply + 1, next_extension
            )
            score = -child_score
            if score > best_score:
                best_score = score
                best_move = col
            if score > alpha:
                alpha = score
            if alpha >= beta:
                if forced_block is None:
                    killers_at_ply = killers[min(ply, MAX_PLY - 1)]
                    if killers_at_ply[0] != col:
                        killers_at_ply[1] = killers_at_ply[0]
                        killers_at_ply[0] = col
                    history[side_index][col] = min(
                        1_000_000, history[side_index][col] + depth * depth + 1
                    )
                break

        if best_score <= original_alpha:
            flag = UPPER
        elif best_score >= original_beta:
            flag = LOWER
        else:
            flag = EXACT
        old = tt.get(key)
        if old is None or depth >= old[0]:
            tt[key] = (depth, best_score, flag, best_move)
        return best_score, best_move

    # Safe legal fallback in case the first full iteration is interrupted.
    fallback = min(
        legal,
        key=lambda col: (
            -strategic_heuristic(apply_move(pos, col), side),
            abs(col - 4), col,
        ),
    )
    best_move = fallback
    best_score = -float("inf")
    completed_depth = 0

    for depth in range(1, max(1, min(20, int(max_depth))) + 1):
        try:
            root_alpha = -float("inf")
            root_beta = float("inf")
            iteration_best = -float("inf")
            iteration_move = best_move
            root_order = legal[:]
            root_order.sort(
                key=lambda col: (
                    col == best_move,
                    strategic_heuristic(apply_move(pos, col), side),
                    -abs(col - 4),
                ),
                reverse=True,
            )
            for col in root_order:
                after = apply_move(pos, col)
                if after.winner == side:
                    score = MATE_SCORE
                else:
                    child_score, _ = search(
                        after, depth - 1, -root_beta, -root_alpha, 1, 4
                    )
                    score = -child_score
                if score > iteration_best:
                    iteration_best = score
                    iteration_move = col
                if score > root_alpha:
                    root_alpha = score
            best_move = iteration_move
            best_score = iteration_best
            completed_depth = depth
            if best_score >= MATE_SCORE - 32:
                break
            if time.perf_counter() >= deadline:
                break
        except _SearchTimeout:
            break

    after = apply_move(pos, best_move)
    score_out = (best_score / MATE_SCORE if abs(best_score) > 100.0
                 else best_score)
    result = _result(
        pos, after, best_move, score_out, started, nodes,
        "gravity-ntuple-minimax-alpha-beta-v1.4.0",
        "بحث خصومي متعدد النقلات؛ التقييم المتعلم مع فحص تهديدات الجاذبية",
        {
            "completedDepth": completed_depth,
            "transpositionEntries": len(tt),
            "evaluationCacheEntries": len(eval_cache),
            "leafEvaluations": leaves,
            "quiescenceNodes": qnodes,
            "timeBudgetMs": round(budget * 1000),
            "timeBudgetReached": time.perf_counter() >= deadline,
            "proofStatus": "not-a-full-game-proof",
        },
    )
    result["depth"] = completed_depth
    result["qnodes"] = qnodes
    result["engine"] = "gravity-ntuple-minimax-alpha-beta-v1.4.0"
    return result
