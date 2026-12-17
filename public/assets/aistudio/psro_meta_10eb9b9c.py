#!/usr/bin/env python3
"""Small-game PSRO meta-solver: regret-matching+ for zero-sum payoff matrices."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Sequence
import math


@dataclass(frozen=True)
class MetaSolution:
    row_strategy: tuple[float, ...]
    column_strategy: tuple[float, ...]
    value: float
    row_best_response: float
    column_best_response: float
    exploitability_gap: float
    iterations: int


def _validate_matrix(matrix: Sequence[Sequence[float]]) -> tuple[int, int]:
    if not matrix or not matrix[0]:
        raise ValueError("payoff matrix must be non-empty")
    rows = len(matrix)
    cols = len(matrix[0])
    if any(len(row) != cols for row in matrix):
        raise ValueError("payoff matrix must be rectangular")
    for row in matrix:
        for value in row:
            if not math.isfinite(float(value)):
                raise ValueError("payoff matrix contains a non-finite value")
    return rows, cols


def _regret_strategy(regrets: list[float]) -> list[float]:
    positive = [max(0.0, value) for value in regrets]
    total = sum(positive)
    if total <= 1e-15:
        return [1.0 / len(regrets)] * len(regrets)
    return [value / total for value in positive]


def solve_zero_sum(matrix: Sequence[Sequence[float]], iterations: int = 100_000) -> MetaSolution:
    """Approximate a Nash equilibrium of a finite zero-sum matrix game.

    `matrix[i][j]` is the row player's payoff. The column player minimizes it.
    The returned exploitability is measured against every policy currently in
    this restricted population; it is not an estimate of full-game exploitability.
    """
    n, m = _validate_matrix(matrix)
    if iterations < 1:
        raise ValueError("iterations must be positive")

    # Shifting by a constant does not change best responses or equilibrium.
    a = [[float(matrix[i][j]) - 0.5 for j in range(m)] for i in range(n)]
    row_regrets = [0.0] * n
    col_regrets = [0.0] * m
    row_sum = [0.0] * n
    col_sum = [0.0] * m

    for _ in range(iterations):
        p = _regret_strategy(row_regrets)
        q = _regret_strategy(col_regrets)
        row_utilities = [sum(a[i][j] * q[j] for j in range(m)) for i in range(n)]
        col_utilities = [-sum(p[i] * a[i][j] for i in range(n)) for j in range(m)]
        current = sum(p[i] * row_utilities[i] for i in range(n))
        for i in range(n):
            row_regrets[i] = max(0.0, row_regrets[i] + row_utilities[i] - current)
            row_sum[i] += p[i]
        for j in range(m):
            col_regrets[j] = max(0.0, col_regrets[j] + col_utilities[j] + current)
            col_sum[j] += q[j]

    p_avg = [value / iterations for value in row_sum]
    q_avg = [value / iterations for value in col_sum]
    p_total, q_total = sum(p_avg), sum(q_avg)
    p_avg = [value / p_total for value in p_avg]
    q_avg = [value / q_total for value in q_avg]

    value = sum(p_avg[i] * float(matrix[i][j]) * q_avg[j]
                for i in range(n) for j in range(m))
    row_br = max(sum(float(matrix[i][j]) * q_avg[j] for j in range(m)) for i in range(n))
    col_br = min(sum(p_avg[i] * float(matrix[i][j]) for i in range(n)) for j in range(m))
    gap = max(0.0, row_br - col_br)
    return MetaSolution(tuple(p_avg), tuple(q_avg), value, row_br, col_br, gap, iterations)
