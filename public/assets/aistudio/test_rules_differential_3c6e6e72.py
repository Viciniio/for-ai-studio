from __future__ import annotations

import random
import unittest
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from game import empty_state, from_moves, play, validate_state, WIN_WINDOWS
from gravity_brain import (
    X, O, W, H, WINDOWS, Position, apply_move, legal_columns, cell_index,
)


class ProductionRulesDifferentialTests(unittest.TestCase):
    def test_winning_windows_match_the_live_engine(self) -> None:
        self.assertEqual(len(WIN_WINDOWS), 92)
        self.assertEqual({frozenset(w) for w in WIN_WINDOWS}, {frozenset(w) for w in WINDOWS})

    def test_random_legal_histories_match_live_engine_after_every_move(self) -> None:
        for seed in range(120):
            rng = random.Random(seed)
            state = empty_state()
            live = Position(0, 0, (0,) * W, X, 0, 0)
            for _ in range(W * H):
                self.assertEqual(list(live.board()), list(state.board))
                self.assertEqual(live.heights, state.heights)
                self.assertEqual(0 if live.side == X else 1, state.to_move)
                self.assertEqual(live.ply, state.ply)
                self.assertEqual(None if not live.winner else (0 if live.winner == X else 1), state.winner)
                validate_state(state)
                if state.terminal:
                    break
                legal = legal_columns(live)
                self.assertEqual(list(state.legal_moves()), legal)
                col = rng.choice(legal)
                state = play(state, col)
                live = apply_move(live, col)
            self.assertEqual(list(live.board()), list(state.board))
            self.assertEqual(live.heights, state.heights)

    def test_state_validator_rejects_turn_mismatch(self) -> None:
        s = empty_state()
        from game import State
        bad = State(s.board, s.heights, 1, 0)
        with self.assertRaises(ValueError):
            validate_state(bad)

    def test_state_validator_rejects_floating_stone(self) -> None:
        from game import State
        board = [0] * (W * H)
        board[cell_index(3, 1)] = 1
        bad = State(tuple(board), (0, 0, 0, 2, 0, 0, 0, 0, 0), 1, 2)
        with self.assertRaises(ValueError):
            validate_state(bad)


if __name__ == "__main__":
    unittest.main(verbosity=2)
