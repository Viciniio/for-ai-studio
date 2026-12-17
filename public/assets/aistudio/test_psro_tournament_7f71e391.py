from __future__ import annotations

import math
import unittest

from psro_meta import solve_zero_sum
from psro_tournament import Policy, build_payoff_matrix


class PSROTournamentTests(unittest.TestCase):
    def test_small_real_game_population_builds_valid_zero_sum_matrix(self) -> None:
        population = [
            Policy("script_attacker", "scripted", "attacker", style="attacker"),
            Policy("script_defender", "scripted", "defender", style="defender"),
        ]
        matrix, results = build_payoff_matrix(population, games_per_pair=2, seed=731)
        self.assertEqual(len(results), 1)
        self.assertEqual(results[0]["games"], 2)
        self.assertAlmostEqual(matrix[0][0], 0.5)
        self.assertAlmostEqual(matrix[1][1], 0.5)
        self.assertAlmostEqual(matrix[0][1] + matrix[1][0], 1.0)
        self.assertTrue(math.isfinite(matrix[0][1]))
        self.assertIn(results[0]["draws"] + results[0]["row_wins"] + results[0]["column_wins"], (2,))

    def test_meta_solver_accepts_empirical_match_matrix(self) -> None:
        matrix = [[0.5, 0.7, 0.4], [0.3, 0.5, 0.6], [0.6, 0.4, 0.5]]
        solution = solve_zero_sum(matrix, iterations=20_000)
        self.assertAlmostEqual(sum(solution.row_strategy), 1.0, places=8)
        self.assertAlmostEqual(sum(solution.column_strategy), 1.0, places=8)
        self.assertTrue(0.0 <= solution.exploitability_gap <= 1.0)
        self.assertTrue(all(x >= 0 for x in solution.row_strategy))
        self.assertTrue(all(x >= 0 for x in solution.column_strategy))


if __name__ == "__main__":
    unittest.main(verbosity=2)
