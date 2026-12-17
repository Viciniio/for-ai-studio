import random
import math
import tempfile
import unittest
from pathlib import Path

import gravity_brain as g
from train_ai import td_lambda_targets


class GravityBrainTests(unittest.TestCase):
    def setUp(self):
        self.model = g.NtupleModel()

    def test_board_geometry_and_pattern_coverage(self):
        self.assertEqual(len(g.WINDOWS), 92)
        self.assertEqual(len(g.PATTERNS), 256)
        self.assertEqual(len(set(g.PATTERNS)), 256)
        for win in g.WINDOW_SETS:
            self.assertTrue(any(win.issubset(set(pattern)) for pattern in g.PATTERNS))

    def test_apply_move_gravity_and_turn(self):
        p = g.Position(0, 0, (0,) * g.W, g.X)
        p = g.apply_move(p, 4)
        self.assertEqual(p.heights[4], 1)
        self.assertEqual(p.side, g.O)
        self.assertTrue(p.x & (1 << g.cell_index(4, 0)))

    def test_direct_win_is_taken(self):
        p = g.replay([0, 8, 1, 8, 2, 7, 3, 7])
        self.assertEqual(p.side, g.X)
        self.assertEqual(g.winning_columns(p, g.X), [4])
        out = g.choose_move(p, self.model)
        self.assertEqual(out["move"], 4)
        self.assertEqual(out["engine"], "immediate-win")

    def test_single_direct_threat_is_blocked(self):
        p = g.replay([8, 0, 8, 1, 7, 2, 7, 3])
        self.assertEqual(p.side, g.X)
        self.assertEqual(g.winning_columns(p, g.O), [4])
        out = g.choose_move(p, self.model)
        self.assertEqual(out["move"], 4)
        self.assertEqual(out["engine"], "immediate-block")

    def test_engine_returns_legal_column_on_random_positions(self):
        rng = random.Random(77)
        for _ in range(30):
            p = g.Position(0, 0, (0,) * g.W, g.X)
            for _ in range(rng.randrange(0, 34)):
                if p.winner:
                    break
                legal = g.legal_columns(p)
                if not legal:
                    break
                p = g.apply_move(p, rng.choice(legal))
            if p.winner or not g.legal_columns(p):
                continue
            out = g.choose_move(p, self.model, 0.12)
            self.assertIn(out["move"], g.legal_columns(p))
            self.assertLessEqual(out["thinkingMs"], 1000)


    def test_adversarial_search_completes_a_depth(self):
        p = g.Position(0, 0, (0,) * g.W, g.X)
        out = g.choose_move(p, self.model, 0.30)
        self.assertIn(out["move"], g.legal_columns(p))
        self.assertGreaterEqual(out["depth"], 1)
        self.assertIn("minimax-alpha-beta", out["engine"])
        self.assertLessEqual(out["thinkingMs"], 1000)
        self.assertEqual(out["tactical"]["proofStatus"], "not-a-full-game-proof")

    def test_adversarial_search_is_mirror_symmetric(self):
        p = g.replay([4, 3, 5, 4])
        pm = g.mirrored(p)
        left = g.choose_move(p, self.model, 0.12)
        right = g.choose_move(pm, self.model, 0.12)
        self.assertEqual(right["move"], g.W - 1 - left["move"])

    def test_mirror_symmetric_heuristic_and_model(self):
        rng = random.Random(8)
        p = g.replay([4, 3, 5, 4, 2, 5, 6, 3, 1, 6, 7, 2])
        pm = g.mirrored(p)
        self.assertAlmostEqual(g.strategic_heuristic(p, g.X),
                               g.strategic_heuristic(pm, g.X), places=7)
        self.model.trained_games = 1
        # Deterministically seed a small subset of entries.
        for i in range(0, min(100000, len(self.model.weights)), 97):
            self.model.weights[i] = rng.uniform(-0.001, 0.001)
        self.assertAlmostEqual(self.model.value(p, g.X),
                               self.model.value(pm, g.X), places=7)

    def test_afterstate_update_moves_value_towards_target(self):
        p = g.replay([4, 3, 5, 4, 2, 5])
        before = self.model.value(p, g.X)
        for _ in range(3):
            self.model.update_afterstate(p, g.X, target=1.0, alpha=0.0003)
        after = self.model.value(p, g.X)
        self.assertGreater(after, before)

    def test_td_lambda_targets_propagate_terminal_signal(self):
        p0 = g.replay([4])
        p1 = g.replay([4, 3, 5])
        targets = td_lambda_targets([p0, p1], g.X, 1.0, self.model,
                                    lam=0.70, n_steps=5)
        self.assertEqual(len(targets), 2)
        self.assertAlmostEqual(targets[-1], 1.0, places=6)
        self.assertGreater(targets[0], 0.0)

    def test_incremental_afterstate_values_match_full_recalculation(self):
        rng = random.Random(20261125)
        self.model.trained_games = 1
        # Nonzero deterministic weights exercise both direct and mirrored tuple tables.
        for i in range(0, len(self.model.weights), 997):
            self.model.weights[i] = rng.uniform(-0.0002, 0.0002)
        checked = 0
        for _ in range(50):
            pos = g.Position(0, 0, (0,) * g.W, g.X)
            for _ in range(rng.randrange(0, 42)):
                if pos.winner:
                    break
                legal = g.legal_columns(pos)
                if not legal:
                    break
                pos = g.apply_move(pos, rng.choice(legal))
            if pos.winner or not g.legal_columns(pos):
                continue
            fast = self.model.afterstate_values_for_legal(pos, pos.side)
            for col in g.legal_columns(pos):
                after = g.apply_move(pos, col)
                if after.winner == pos.side:
                    self.assertEqual(fast[col], 1.0)
                else:
                    self.assertAlmostEqual(fast[col], self.model.value(after, pos.side), places=6)
                checked += 1
        self.assertGreaterEqual(checked, 100)


    def test_exploration_never_chooses_an_immediate_blunder_if_safe_move_exists(self):
        moves = [1, 0, 1, 6, 4, 5, 2, 0, 3, 5, 4, 6, 0, 4, 6, 1, 0,
                 6, 4, 4, 2, 3, 0, 4, 1, 5, 4, 0, 6, 6, 2, 1, 3, 3]
        pos = g.replay(moves)
        opponent = g.O if pos.side == g.X else g.X
        unsafe = [c for c in g.legal_columns(pos)
                  if g.winning_columns(g.apply_move(pos, c), opponent)]
        self.assertEqual(unsafe, [2])
        # epsilon=1 requests pure exploration; tactical safety must still filter it.
        for seed in range(20):
            move = g.choose_training_move(pos, self.model, random.Random(seed), epsilon=1.0)
            self.assertNotEqual(move, 2)

    def test_target_network_update_moves_towards_online_model(self):
        online = self.model.clone()
        target = self.model.clone()
        pos = g.replay([4, 3, 5, 4, 2, 5])
        online.update_afterstate(pos, g.X, target=1.0, alpha=0.0003)
        before = target.value(pos, g.X)
        target.ema_from(online, tau=0.25)
        after = target.value(pos, g.X)
        self.assertGreater(after, before)

    def test_model_save_load_roundtrip(self):
        self.model.trained_games = 12
        self.model.training_steps = 456
        self.model.weights[0] = 0.00125
        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / "model.bin"
            self.model.save(path)
            loaded = g.NtupleModel.load(path)
            self.assertEqual(loaded.trained_games, 12)
            self.assertEqual(loaded.training_steps, 456)
            self.assertAlmostEqual(loaded.weights[0], 0.00125, places=7)
            self.assertEqual(len(loaded.weights), len(self.model.weights))

    def test_rejects_invalid_history(self):
        with self.assertRaises(ValueError):
            g.validate_history([0, 9])
        with self.assertRaises(ValueError):
            g.validate_history([0, 8, 1, 8, 2, 7, 3, 7, 4, 6])


if __name__ == "__main__":
    unittest.main(verbosity=2)
