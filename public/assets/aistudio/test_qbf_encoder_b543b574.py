from __future__ import annotations

import random
import unittest

from game import from_moves
from qbf_encoder import encode_forced_win, bounded_value_by_matrix, exact_bounded_value
from qdimacs_audit import audit_qdimacs_text


class QBFEncoderTests(unittest.TestCase):
    def make_live_history(self, seed: int, min_plies: int = 5, max_plies: int = 18) -> list[int]:
        rng = random.Random(seed)
        for _ in range(200):
            state_moves: list[int] = []
            state = from_moves(state_moves)
            target = rng.randint(min_plies, max_plies)
            for _ply in range(target):
                if state.terminal:
                    break
                col = rng.choice(state.legal_moves())
                state_moves.append(col)
                state = from_moves(state_moves)
            if not state.terminal:
                return state_moves
        raise AssertionError("could not create a live random position")

    def test_qbf_matrix_matches_independent_game_oracle_short_horizons(self) -> None:
        # Same 9x7 / connect-five game. Short bounded horizons keep exhaustive
        # test evaluation small while exercising the full board geometry.
        for seed in range(8):
            moves = self.make_live_history(seed)
            state = from_moves(moves)
            for computer in (0, 1):
                for horizon in (1, 2, 3):
                    enc = encode_forced_win(state, computer, horizon)
                    self.assertEqual(
                        bounded_value_by_matrix(enc),
                        exact_bounded_value(state, computer, horizon),
                        msg=f"seed={seed}, moves={moves}, computer={computer}, horizon={horizon}",
                    )

    def test_invalid_human_move_is_a_dont_care_branch(self) -> None:
        # A legal partial history with a deliberately full column is awkward
        # to reach before a win, so exercise the branch by selecting a 4-bit
        # column code outside 0..8: matrix must be true when human moves.
        moves = [4, 3, 4, 3, 4, 3]
        state = from_moves(moves)
        computer = 1  # player 0 is to move, so the first future choice is universal
        enc = encode_forced_win(state, computer, 1)
        # Human universal choice 9 is illegal, making path_valid false; the
        # final implication must be true for this branch.
        self.assertTrue(enc.cnf.matrix_value([9]))

    def test_illegal_computer_move_is_rejected(self) -> None:
        moves = [4, 3, 4, 3, 4, 3]
        state = from_moves(moves)
        computer = 0  # player 0 is to move and is the computer
        enc = encode_forced_win(state, computer, 1)
        self.assertFalse(enc.cnf.matrix_value([9]))

    def test_prefix_alternates_player_quantifiers(self) -> None:
        state = from_moves([4, 3, 4])  # player 1 to move
        enc = encode_forced_win(state, computer_player=1, plies=4)
        qblocks = [q for q, variables in enc.cnf.blocks if variables]
        self.assertEqual(qblocks[:4], ["e", "a", "e", "a"])

    def test_immediate_forced_win_formula_is_true(self) -> None:
        # X has four vertical stones, the board is still live, and X moves now.
        state = from_moves([4, 0, 4, 1, 4, 2, 4, 3])
        self.assertTrue(exact_bounded_value(state, computer_player=0, plies=1))
        enc = encode_forced_win(state, computer_player=0, plies=1)
        self.assertTrue(bounded_value_by_matrix(enc))

    def test_empty_root_cannot_force_a_win_in_one_ply(self) -> None:
        state = from_moves([])
        self.assertFalse(exact_bounded_value(state, computer_player=0, plies=1))
        enc = encode_forced_win(state, computer_player=0, plies=1)
        self.assertFalse(bounded_value_by_matrix(enc))

    def test_emitted_qdimacs_passes_structural_audit(self) -> None:
        enc = encode_forced_win(from_moves([4, 0, 4, 1, 4, 2, 4, 3]), computer_player=0, plies=3)
        audit = audit_qdimacs_text(enc.cnf.to_qdimacs())
        self.assertEqual(audit.variables, enc.stats["variables"])
        self.assertEqual(audit.clauses, enc.stats["clauses"])

    def test_root_63_ply_formula_emits(self) -> None:
        enc = encode_forced_win(from_moves([]), computer_player=0, plies=63)
        qdimacs = enc.cnf.to_qdimacs()
        self.assertTrue(qdimacs.startswith("p cnf "))
        self.assertEqual(len(enc.cnf.choice_vars), 63)
        self.assertEqual(enc.cnf.blocks[0][0], "e")
        self.assertGreater(enc.stats["variables"], 0)
        self.assertGreater(enc.stats["clauses"], 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
