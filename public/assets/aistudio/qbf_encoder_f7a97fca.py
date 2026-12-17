"""QDIMACS encoder for a bounded forced-win strategy in gravity Connect-5 9x7.

The QBF quantifiers model alternating choices:
    computer move: existential (the synthesized policy chooses it)
    opponent move: universal (the opponent may choose any legal column)

Illegal universal choices are don't-care branches. Illegal existential choices
are forbidden while the game is live. The formula is true exactly when the
computer can force an actual win within --plies moves from the supplied state.

This module emits QDIMACS; it does not contain or pretend to be a QBF solver.
"""
from __future__ import annotations

import argparse
import json
from dataclasses import dataclass
from pathlib import Path
from typing import TypeAlias

from game import HEIGHT, WIDTH, WIN_WINDOWS, State, from_moves, play, validate_state

Lit: TypeAlias = int | bool


class CircuitCNF:
    def __init__(self) -> None:
        self.var_count = 0
        self.clauses: list[list[int]] = []
        self.blocks: list[tuple[str, list[int]]] = []
        self.gates: dict[int, tuple[str, tuple[Lit, ...]]] = {}
        self.choice_vars: list[tuple[int, tuple[int, ...], int]] = []  # ply, bits, player(0/1)

    def begin_block(self, quantifier: str) -> None:
        if quantifier not in ("e", "a"):
            raise ValueError("quantifier must be 'e' or 'a'")
        if self.blocks and self.blocks[-1][0] == quantifier:
            return
        self.blocks.append((quantifier, []))

    def new_var(self) -> int:
        if not self.blocks:
            self.begin_block("e")
        self.var_count += 1
        self.blocks[-1][1].append(self.var_count)
        return self.var_count

    @staticmethod
    def neg(lit: Lit) -> Lit:
        if isinstance(lit, bool):
            return not lit
        return -lit

    def add_clause(self, *literals: Lit) -> None:
        out: list[int] = []
        seen: set[int] = set()
        for lit in literals:
            if isinstance(lit, bool):
                if lit:
                    return
                continue
            if -lit in seen:
                return
            if lit not in seen:
                seen.add(lit)
                out.append(lit)
        self.clauses.append(out)

    def and_(self, *literals: Lit) -> Lit:
        flat: list[Lit] = []
        seen: set[Lit] = set()
        for lit in literals:
            if lit is False:
                return False
            if lit is True:
                continue
            if -lit in seen:  # type: ignore[operator]
                return False
            if lit not in seen:
                seen.add(lit)
                flat.append(lit)
        if not flat:
            return True
        if len(flat) == 1:
            return flat[0]
        z = self.new_var()
        self.gates[z] = ("and", tuple(flat))
        for lit in flat:
            self.add_clause(-z, lit)
        self.add_clause(z, *(self.neg(x) for x in flat))
        return z

    def or_(self, *literals: Lit) -> Lit:
        flat: list[Lit] = []
        seen: set[Lit] = set()
        for lit in literals:
            if lit is True:
                return True
            if lit is False:
                continue
            if -lit in seen:  # type: ignore[operator]
                return True
            if lit not in seen:
                seen.add(lit)
                flat.append(lit)
        if not flat:
            return False
        if len(flat) == 1:
            return flat[0]
        z = self.new_var()
        self.gates[z] = ("or", tuple(flat))
        for lit in flat:
            self.add_clause(z, -lit)
        self.add_clause(-z, *flat)
        return z

    def implies(self, a: Lit, b: Lit) -> Lit:
        return self.or_(self.neg(a), b)

    def evaluate_gate_variables(self, choice_values: list[int]) -> dict[int, bool]:
        if len(choice_values) != len(self.choice_vars):
            raise ValueError("wrong number of move choices")
        values: dict[int, bool] = {}
        for (_, bits, _), value in zip(self.choice_vars, choice_values):
            if not 0 <= value < 16:
                raise ValueError("move choice must be a 4-bit value")
            for bit_index, var in enumerate(bits):
                values[var] = bool((value >> bit_index) & 1)

        def eval_lit(lit: Lit) -> bool:
            if isinstance(lit, bool):
                return lit
            return values[abs(lit)] if lit > 0 else not values[abs(lit)]

        for var, (op, args) in self.gates.items():
            if op == "and":
                values[var] = all(eval_lit(x) for x in args)
            elif op == "or":
                values[var] = any(eval_lit(x) for x in args)
            else:
                raise AssertionError(f"unknown gate operation: {op}")
        return values

    def matrix_value(self, choice_values: list[int]) -> bool:
        values = self.evaluate_gate_variables(choice_values)
        for clause in self.clauses:
            sat = False
            for lit in clause:
                v = values[abs(lit)]
                if v == (lit > 0):
                    sat = True
                    break
            if not sat:
                return False
        return True

    def to_qdimacs(self) -> str:
        lines = [f"p cnf {self.var_count} {len(self.clauses)}"]
        for quantifier, variables in self.blocks:
            if variables:
                lines.append(quantifier + " " + " ".join(map(str, variables)) + " 0")
        for clause in self.clauses:
            lines.append((" ".join(map(str, clause)) + " " if clause else "") + "0")
        return "\n".join(lines) + "\n"


@dataclass
class Encoding:
    cnf: CircuitCNF
    state: State
    computer_player: int
    plies: int
    result_lit: Lit

    @property
    def stats(self) -> dict[str, int]:
        return {
            "variables": self.cnf.var_count,
            "clauses": len(self.cnf.clauses),
            "quantifier_blocks": len(self.cnf.blocks),
            "move_choices": len(self.cnf.choice_vars),
            "gates": len(self.cnf.gates),
        }


def _eq_bits_const(cnf: CircuitCNF, bits: tuple[int, ...], value: int) -> Lit:
    terms: list[Lit] = []
    for i, bit in enumerate(bits):
        terms.append(bit if (value >> i) & 1 else -bit)
    return cnf.and_(*terms)


def encode_forced_win(state: State, computer_player: int, plies: int) -> Encoding:
    validate_state(state)
    if computer_player not in (0, 1):
        raise ValueError("computer_player must be 0 (first) or 1 (second)")
    remaining = WIDTH * HEIGHT - state.ply
    if not 0 <= plies <= remaining:
        raise ValueError(f"plies must be between 0 and remaining cells ({remaining})")

    cnf = CircuitCNF()
    # State bits are represented by constants initially, then by circuit outputs.
    board_comp: list[list[Lit]] = [[state.board[c * HEIGHT + r] == computer_player + 1 for r in range(HEIGHT)] for c in range(WIDTH)]
    board_human: list[list[Lit]] = [[state.board[c * HEIGHT + r] == (computer_player ^ 1) + 1 for r in range(HEIGHT)] for c in range(WIDTH)]
    height_onehot: list[list[Lit]] = [[state.heights[c] == r for r in range(HEIGHT + 1)] for c in range(WIDTH)]
    live: Lit = not state.terminal
    path_valid: Lit = True
    comp_won: Lit = state.winner == computer_player
    human_won: Lit = state.winner is not None and state.winner != computer_player

    # Any state that is already terminal has a constant result.
    if state.terminal:
        result: Lit = state.winner == computer_player
        cnf.begin_block("e")
        cnf.add_clause(result)
        return Encoding(cnf, state, computer_player, plies, result)

    for offset in range(plies):
        player = (state.to_move + offset) & 1
        is_computer = player == computer_player
        cnf.begin_block("e" if is_computer else "a")
        move_bits = tuple(cnf.new_var() for _ in range(4))
        cnf.choice_vars.append((offset, move_bits, player))

        # The transition circuit is existentially quantified after the move
        # choice. It is functionally determined by that choice and prior state.
        cnf.begin_block("e")
        pick = tuple(_eq_bits_const(cnf, move_bits, c) for c in range(WIDTH))
        legal_terms = [cnf.and_(pick[c], cnf.neg(height_onehot[c][HEIGHT])) for c in range(WIDTH)]
        move_legal = cnf.or_(*legal_terms)

        if is_computer:
            # Every live, valid computer branch must choose a legal column.
            cnf.add_clause(cnf.neg(cnf.and_(path_valid, live)), move_legal)
            next_path_valid = path_valid
        else:
            # An illegal universal choice is a don't-care branch, not a loss.
            next_path_valid = cnf.and_(path_valid, cnf.or_(cnf.neg(live), move_legal))

        can_put: list[Lit] = [
            cnf.and_(path_valid, live, pick[c], cnf.neg(height_onehot[c][HEIGHT]))
            for c in range(WIDTH)
        ]
        put: list[list[Lit]] = [[cnf.and_(can_put[c], height_onehot[c][r]) for r in range(HEIGHT)] for c in range(WIDTH)]

        next_comp: list[list[Lit]] = []
        next_human: list[list[Lit]] = []
        for c in range(WIDTH):
            comp_col: list[Lit] = []
            human_col: list[Lit] = []
            for r in range(HEIGHT):
                if is_computer:
                    comp_col.append(cnf.or_(board_comp[c][r], put[c][r]))
                    human_col.append(board_human[c][r])
                else:
                    comp_col.append(board_comp[c][r])
                    human_col.append(cnf.or_(board_human[c][r], put[c][r]))
            next_comp.append(comp_col)
            next_human.append(human_col)

        next_heights: list[list[Lit]] = []
        for c in range(WIDTH):
            shift = can_put[c]
            row_states: list[Lit] = [cnf.and_(height_onehot[c][0], cnf.neg(shift))]
            for r in range(1, HEIGHT):
                row_states.append(cnf.or_(
                    cnf.and_(height_onehot[c][r], cnf.neg(shift)),
                    cnf.and_(height_onehot[c][r - 1], shift),
                ))
            row_states.append(cnf.or_(height_onehot[c][HEIGHT], cnf.and_(height_onehot[c][HEIGHT - 1], shift)))
            next_heights.append(row_states)

        # Since a live state has no pre-existing winner, a win after this move
        # is exactly a five-window present in the updated board.
        comp_window_lits: list[Lit] = []
        human_window_lits: list[Lit] = []
        for window in WIN_WINDOWS:
            comp_window_lits.append(cnf.and_(*(next_comp[idx // HEIGHT][idx % HEIGHT] for idx in window)))
            human_window_lits.append(cnf.and_(*(next_human[idx // HEIGHT][idx % HEIGHT] for idx in window)))
        comp_won = cnf.or_(comp_won, cnf.or_(*comp_window_lits))
        human_won = cnf.or_(human_won, cnf.or_(*human_window_lits))
        full = cnf.and_(*(next_heights[c][HEIGHT] for c in range(WIDTH)))
        live = cnf.and_(next_path_valid, live, cnf.neg(comp_won), cnf.neg(human_won), cnf.neg(full))
        path_valid = next_path_valid
        board_comp, board_human, height_onehot = next_comp, next_human, next_heights

    result = cnf.implies(path_valid, comp_won)
    cnf.add_clause(result)
    return Encoding(cnf, state, computer_player, plies, result)


def bounded_value_by_matrix(encoding: Encoding) -> bool:
    """Exhaustive move-quantifier evaluator for small test horizons.

    This is intentionally only a validation oracle for short horizons. It
    evaluates the emitted CNF matrix after assigning all move variables and
    the functionally-defined circuit variables. It is not the production QBF
    solver and should not be used for the 63-ply root formula.
    """
    cnf = encoding.cnf
    choices = [0] * len(cnf.choice_vars)

    def visit(state: State, offset: int) -> bool:
        if offset == encoding.plies or state.terminal:
            for j in range(offset, encoding.plies):
                choices[j] = 0
            return cnf.matrix_value(choices)
        move_ply, _bits, player = cnf.choice_vars[offset]
        assert move_ply == offset
        is_computer = player == encoding.computer_player
        legal = state.legal_moves()
        if not legal:
            for j in range(offset, encoding.plies):
                choices[j] = 0
            return cnf.matrix_value(choices)
        if is_computer:
            # Exists: at least one legal computer action must satisfy all later
            # universal replies.
            for col in legal:
                choices[offset] = col
                child = play(state, col)
                if visit(child, offset + 1):
                    return True
            return False
        # Forall legal opponent actions. Illegal codes are don't-care branches;
        # they are separately checked by test_illegal_universal_branch.
        for col in legal:
            choices[offset] = col
            child = play(state, col)
            if not visit(child, offset + 1):
                return False
        return True

    return visit(encoding.state, 0)


def exact_bounded_value(state: State, computer_player: int, plies: int) -> bool:
    """Independent game-rule oracle for whether computer can force a win within plies."""
    if state.winner is not None:
        return state.winner == computer_player
    if state.draw or plies == 0:
        return False
    legal = state.legal_moves()
    if state.to_move == computer_player:
        return any(exact_bounded_value(play(state, c), computer_player, plies - 1) for c in legal)
    return all(exact_bounded_value(play(state, c), computer_player, plies - 1) for c in legal)


def main() -> int:
    parser = argparse.ArgumentParser(description="Emit a bounded Connect-5 forced-win QDIMACS formula")
    parser.add_argument("--moves", default="", help="comma-separated 0-based columns describing a legal starting history")
    parser.add_argument("--computer-seat", choices=("first", "second"), default="first")
    parser.add_argument("--plies", type=int, default=63, help="number of future plies represented (63 from empty board)")
    parser.add_argument("--out", default="artifacts/connect5_9x7_forced_win.qdimacs")
    parser.add_argument("--stats", default="artifacts/connect5_9x7_forced_win.stats.json")
    args = parser.parse_args()
    moves = [int(x.strip()) for x in args.moves.split(",") if x.strip()]
    state = from_moves(moves)
    seat = 0 if args.computer_seat == "first" else 1
    encoding = encode_forced_win(state, seat, args.plies)
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(encoding.cnf.to_qdimacs(), encoding="ascii")
    stats = {
        "schema": "connect5-9x7-bounded-forced-win-qbf-v1",
        "rules": {"width": WIDTH, "height": HEIGHT, "connect": 5, "gravity": True},
        "start_moves_0_based": moves,
        "computer_seat": args.computer_seat,
        "plies": args.plies,
        "formula_result_literal": encoding.result_lit,
        "stats": encoding.stats,
        "interpretation": "QBF truth means there exists a legal computer strategy that wins against every legal opponent reply within the encoded horizon. This is not a claim that the 63-ply root formula has been solved.",
    }
    stats_path = Path(args.stats)
    stats_path.parent.mkdir(parents=True, exist_ok=True)
    stats_path.write_text(json.dumps(stats, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(stats, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
