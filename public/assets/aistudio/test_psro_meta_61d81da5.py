from __future__ import annotations
import unittest
from psro_meta import solve_zero_sum


class PSROMetaSolverTests(unittest.TestCase):
    def test_rock_paper_scissors_discovers_mixed_equilibrium(self):
        # Row score matrix: tie=.5, win=1, loss=0.
        matrix = [
            [0.5, 0.0, 1.0],
            [1.0, 0.5, 0.0],
            [0.0, 1.0, 0.5],
        ]
        sol = solve_zero_sum(matrix, iterations=120_000)
        for p in sol.row_strategy:
            self.assertAlmostEqual(p, 1 / 3, delta=0.025)
        for q in sol.column_strategy:
            self.assertAlmostEqual(q, 1 / 3, delta=0.025)
        self.assertAlmostEqual(sol.value, 0.5, delta=0.015)
        self.assertLess(sol.exploitability_gap, 0.03)

    def test_strictly_dominant_policy_is_selected(self):
        matrix = [
            [0.5, 1.0],
            [0.0, 0.5],
        ]
        sol = solve_zero_sum(matrix, iterations=40_000)
        self.assertGreater(sol.row_strategy[0], 0.98)
        self.assertGreater(sol.column_strategy[0], 0.98)
        self.assertLess(sol.exploitability_gap, 0.02)

    def test_rejects_bad_matrix(self):
        with self.assertRaises(ValueError):
            solve_zero_sum([[0.5, 0.1], [0.2]], iterations=20)

    def test_rejects_nonpositive_iteration_count(self):
        with self.assertRaises(ValueError):
            solve_zero_sum([[0.5]], iterations=0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
