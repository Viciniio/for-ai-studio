"""Exact rules model for the 9x7 gravity Connect-5 project.

Cell indexing matches the V16 worker: index = column * HEIGHT + row,
with row 0 at the bottom of a column.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Iterable

WIDTH = 9
HEIGHT = 7
CONNECT = 5
CELLS = WIDTH * HEIGHT


def build_winning_windows(width: int = WIDTH, height: int = HEIGHT, connect: int = CONNECT) -> tuple[tuple[int, ...], ...]:
    windows: list[tuple[int, ...]] = []
    directions = ((1, 0), (0, 1), (1, 1), (1, -1))
    for col in range(width):
        for row in range(height):
            for dc, dr in directions:
                end_c = col + (connect - 1) * dc
                end_r = row + (connect - 1) * dr
                if 0 <= end_c < width and 0 <= end_r < height:
                    windows.append(tuple((col + i * dc) * height + row + i * dr for i in range(connect)))
    return tuple(windows)


WIN_WINDOWS = build_winning_windows()
assert len(WIN_WINDOWS) == 92


@dataclass(frozen=True)
class State:
    board: tuple[int, ...]       # 0=empty, 1=first player, 2=second player
    heights: tuple[int, ...]    # number of occupied cells in each column
    to_move: int                 # 0=first player, 1=second player
    ply: int
    winner: int | None = None    # 0=first, 1=second
    draw: bool = False

    @property
    def terminal(self) -> bool:
        return self.winner is not None or self.draw

    def legal_moves(self) -> tuple[int, ...]:
        if self.terminal:
            return ()
        return tuple(c for c, h in enumerate(self.heights) if h < HEIGHT)


def empty_state() -> State:
    return State((0,) * CELLS, (0,) * WIDTH, 0, 0)


def has_won(board: tuple[int, ...] | list[int], player_value: int) -> bool:
    return any(all(board[i] == player_value for i in line) for line in WIN_WINDOWS)


def play(state: State, col: int) -> State:
    if state.terminal:
        raise ValueError("cannot play after the game has ended")
    if not isinstance(col, int) or not 0 <= col < WIDTH:
        raise ValueError(f"column must be in 0..{WIDTH - 1}")
    row = state.heights[col]
    if row >= HEIGHT:
        raise ValueError(f"column {col} is full")
    board = list(state.board)
    board[col * HEIGHT + row] = state.to_move + 1
    heights = list(state.heights)
    heights[col] += 1
    winner = state.to_move if has_won(board, state.to_move + 1) else None
    ply = state.ply + 1
    draw = winner is None and ply == CELLS
    return State(tuple(board), tuple(heights), state.to_move ^ 1, ply, winner, draw)


def from_moves(moves: Iterable[int]) -> State:
    state = empty_state()
    for ply, col in enumerate(moves):
        if state.terminal:
            raise ValueError(f"history continues after terminal position at ply {ply}")
        state = play(state, int(col))
    return state


def validate_state(state: State) -> None:
    """Reject any state that cannot arise from a legal alternating game."""
    if len(state.board) != CELLS or len(state.heights) != WIDTH:
        raise ValueError("invalid board dimensions")
    if state.to_move not in (0, 1) or state.ply != sum(state.heights):
        raise ValueError("inconsistent turn or ply count")
    if state.to_move != (state.ply & 1):
        raise ValueError("side-to-move is inconsistent with alternating turns")
    if any(v not in (0, 1, 2) for v in state.board):
        raise ValueError("invalid piece code")

    first_count = sum(v == 1 for v in state.board)
    second_count = sum(v == 2 for v in state.board)
    if first_count != (state.ply + 1) // 2 or second_count != state.ply // 2:
        raise ValueError("piece counts are inconsistent with alternating turns")

    for c, h in enumerate(state.heights):
        if not 0 <= h <= HEIGHT:
            raise ValueError("invalid column height")
        for r in range(HEIGHT):
            expected_nonempty = r < h
            actual_nonempty = state.board[c * HEIGHT + r] != 0
            if expected_nonempty != actual_nonempty:
                raise ValueError(f"floating stone or height mismatch in column {c}")

    first_won = has_won(state.board, 1)
    second_won = has_won(state.board, 2)
    if first_won and second_won:
        raise ValueError("both players cannot have winning lines in a reachable state")
    if state.winner is None:
        if first_won or second_won:
            raise ValueError("winning board is missing its winner marker")
    elif state.winner == 0:
        if not first_won or second_won:
            raise ValueError("winner marker does not match the board")
    elif state.winner == 1:
        if not second_won or first_won:
            raise ValueError("winner marker does not match the board")
    else:
        raise ValueError("invalid winner code")

    if state.draw != (state.ply == CELLS and state.winner is None):
        raise ValueError("draw marker does not match board fullness and winner")
