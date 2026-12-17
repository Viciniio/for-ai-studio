#!/usr/bin/env python3
"""Gravity Strategic Learner v1.2.0 for 9x7 Connect-Five.

Core: gravity-aware 8-cell N-tuple afterstate value function.
Training: self-play TD(lambda), target-network bootstrapping and opponent league.
Move-time: exact immediate tactics plus a bounded adversarial reply audit.
No DFPN, MCTS, proof solver, opening book, or human-game memory.
"""
from __future__ import annotations

from array import array
from dataclasses import dataclass
import hashlib
import math
import os
import struct
import time
from pathlib import Path
from typing import Iterable

W, H, WIN = 9, 7, 5
EMPTY, X, O = 0, 1, 2
CELL_COUNT = W * H
TUPLE_SIZE = 8
PATTERN_COUNT = 256
PATTERN_TABLE = 4 ** TUPLE_SIZE
MODEL_MAGIC = b"G5NTUP02"
MODEL_HEADER = struct.Struct("<8sIIII32s")


def cell_index(c: int, r: int) -> int:
    return c * H + r


def cell_coord(i: int) -> tuple[int, int]:
    return i // H, i % H


def build_windows() -> list[tuple[int, ...]]:
    windows: list[tuple[int, ...]] = []
    # Horizontal: 7 rows x 5 starts = 35.
    for c in range(W - WIN + 1):
        for r in range(H):
            windows.append(tuple(cell_index(c + k, r) for k in range(WIN)))
    # Vertical: 9 columns x 3 starts = 27.
    for c in range(W):
        for r in range(H - WIN + 1):
            windows.append(tuple(cell_index(c, r + k) for k in range(WIN)))
    # Two diagonals: 15 each.
    for dc, dr in ((1, 1), (1, -1)):
        for c in range(W - WIN + 1):
            for r in range(H):
                er = r + dr * (WIN - 1)
                if 0 <= er < H:
                    windows.append(tuple(cell_index(c + dc * k, r + dr * k)
                                         for k in range(WIN)))
    if len(windows) != 92:
        raise RuntimeError(f"Expected 92 winning windows, got {len(windows)}")
    return windows


WINDOWS = build_windows()
WIN_MASKS = tuple(sum(1 << p for p in win) for win in WINDOWS)
WINDOW_SETS = tuple(frozenset(win) for win in WINDOWS)


def _context_cells(union: set[int]) -> list[int]:
    """Order nearby cells by gravity/support relevance, then by stable geometry."""
    scores: dict[int, int] = {}
    for p in union:
        c, r = cell_coord(p)
        candidates = (
            (c, r - 1, 12),   # cell directly below a target: the most relevant support
            (c, r + 1, 7),
            (c - 1, r, 5),
            (c + 1, r, 5),
            (c - 1, r - 1, 3),
            (c + 1, r - 1, 3),
            (c - 1, r + 1, 2),
            (c + 1, r + 1, 2),
        )
        for cc, rr, score in candidates:
            if 0 <= cc < W and 0 <= rr < H:
                q = cell_index(cc, rr)
                if q not in union:
                    scores[q] = max(scores.get(q, 0), score)
    return sorted(scores, key=lambda q: (-scores[q], abs(cell_coord(q)[0] - 4), q))


def _pad_pattern(cells: set[int]) -> tuple[int, ...] | None:
    if len(cells) > TUPLE_SIZE:
        return None
    result = set(cells)
    for q in _context_cells(result):
        if len(result) == TUPLE_SIZE:
            break
        result.add(q)
    if len(result) != TUPLE_SIZE:
        # Deterministic fallback: closest cells not already represented.
        remaining = [p for p in range(CELL_COUNT) if p not in result]
        remaining.sort(key=lambda p: (
            min(abs(cell_coord(p)[0] - cell_coord(q)[0]) +
                abs(cell_coord(p)[1] - cell_coord(q)[1]) for q in result), p))
        for q in remaining:
            result.add(q)
            if len(result) == TUPLE_SIZE:
                break
    return tuple(sorted(result)) if len(result) == TUPLE_SIZE else None


def build_patterns() -> list[tuple[int, ...]]:
    """Build 256 structured 8-cell tuples, covering all 92 win windows.

    92 base tuples each contain one complete winning window and local support context.
    103 cross-window tuples encode pairs of intersecting/nearby winning windows.
    61 local 3x3 motifs encode intersection and fork geometry.
    """
    base: list[tuple[int, ...]] = []
    for win in WINDOWS:
        pat = _pad_pattern(set(win))
        if pat is None:
            raise RuntimeError("Could not construct base tuple")
        base.append(pat)
    # Base tuples are intentionally one-per-window, so every win window is represented.
    if len(base) != 92:
        raise RuntimeError("Base tuple coverage mismatch")

    pair_candidates: set[tuple[int, ...]] = set()
    for i, first in enumerate(WINDOWS):
        for second in WINDOWS[i + 1:]:
            union = set(first) | set(second)
            if 5 < len(union) <= TUPLE_SIZE:
                pat = _pad_pattern(union)
                if pat is not None and pat not in base:
                    pair_candidates.add(pat)
    # Rank cross-window tuples by how many win windows they contain, direction diversity,
    # and how widely they distribute their cells across columns.
    direction_sets: dict[tuple[int, ...], tuple[int, ...]] = {}
    for pat in pair_candidates:
        pset = set(pat)
        contained = [i for i, w in enumerate(WINDOW_SETS) if w.issubset(pset)]
        dirs = set()
        for i in contained:
            win = WINDOWS[i]
            c0, r0 = cell_coord(win[0]); c1, r1 = cell_coord(win[-1])
            dirs.add((0 if r1 == r0 else (1 if c1 == c0 else (2 if (c1-c0)*(r1-r0)>0 else 3))))
        direction_sets[pat] = tuple(sorted(dirs))
    pair_sorted = sorted(
        pair_candidates,
        key=lambda p: (
            -sum(1 for win in WINDOW_SETS if win.issubset(set(p))),
            -len(direction_sets[p]),
            -len({cell_coord(q)[0] for q in p}),
            p,
        ),
    )

    local_candidates: set[tuple[int, ...]] = set()
    # Every 3x3 local patch, with one cell removed, gives eight-cell intersection motifs.
    for c in range(W - 2):
        for r in range(H - 2):
            block = [cell_index(c + dc, r + dr)
                     for dc in range(3) for dr in range(3)]
            for missing in range(9):
                pat = tuple(sorted(block[:missing] + block[missing + 1:]))
                if pat not in base and pat not in pair_candidates:
                    local_candidates.add(pat)
    # 4x2 blocks encode horizontal/vertical interactions around the same support columns.
    for c in range(W - 3):
        for r in range(H - 1):
            pat = tuple(sorted(cell_index(c + dc, r + dr)
                               for dc in range(4) for dr in range(2)))
            if pat not in base and pat not in pair_candidates:
                local_candidates.add(pat)
    local_sorted = sorted(
        local_candidates,
        key=lambda p: (
            -sum(1 for win in WINDOW_SETS if win.issubset(set(p))),
            -len({cell_coord(q)[0] for q in p}),
            -sum(4 - abs(cell_coord(q)[0] - 4) for q in p),
            p,
        ),
    )
    patterns = base + pair_sorted[:103]
    need = PATTERN_COUNT - len(patterns)
    patterns.extend(local_sorted[:need])
    if len(patterns) != PATTERN_COUNT:
        raise RuntimeError(f"Expected {PATTERN_COUNT} tuples, got {len(patterns)}")
    if len(set(patterns)) != PATTERN_COUNT:
        raise RuntimeError("Duplicate tuple in pattern bank")
    # Explicitly verify every winning window is fully represented.
    for win in WINDOW_SETS:
        if not any(win.issubset(set(p)) for p in patterns):
            raise RuntimeError("A winning window is missing from the tuple bank")
    return patterns


PATTERNS = build_patterns()
PATTERN_CELL_POSITIONS: list[list[tuple[int, int]]] = [[] for _ in range(CELL_COUNT)]
for _pi, _pat in enumerate(PATTERNS):
    for _slot, _cell in enumerate(_pat):
        PATTERN_CELL_POSITIONS[_cell].append((_pi, _slot))
_PATTERN_SIG = hashlib.sha256(
    b"|".join(",".join(map(str, p)).encode("ascii") for p in PATTERNS)
).digest()


@dataclass(frozen=True)
class Position:
    x: int
    o: int
    heights: tuple[int, ...]
    side: int
    ply: int = 0
    winner: int = 0

    def stones(self, player: int) -> int:
        return self.x if player == X else self.o

    def board(self) -> list[int]:
        cells = [EMPTY] * CELL_COUNT
        bits = self.x
        while bits:
            lsb = bits & -bits
            i = lsb.bit_length() - 1
            cells[i] = X
            bits ^= lsb
        bits = self.o
        while bits:
            lsb = bits & -bits
            i = lsb.bit_length() - 1
            cells[i] = O
            bits ^= lsb
        return cells


def has_five(bits: int) -> bool:
    return any((bits & mask) == mask for mask in WIN_MASKS)


def legal_columns(pos: Position) -> list[int]:
    return [c for c, h in enumerate(pos.heights) if h < H]


def apply_move(pos: Position, col: int) -> Position:
    if not isinstance(col, int) or isinstance(col, bool) or not 0 <= col < W:
        raise ValueError("العمود يجب أن يكون رقماً من 0 إلى 8")
    row = pos.heights[col]
    if row >= H:
        raise ValueError(f"العمود {chr(65 + col)} ممتلئ")
    bit = 1 << cell_index(col, row)
    if pos.side == X:
        nx, no = pos.x | bit, pos.o
    else:
        nx, no = pos.x, pos.o | bit
    winner = pos.side if has_five(nx if pos.side == X else no) else 0
    heights = list(pos.heights)
    heights[col] += 1
    return Position(nx, no, tuple(heights), O if pos.side == X else X,
                    pos.ply + 1, winner)


def winning_columns(pos: Position, player: int) -> list[int]:
    stones = pos.stones(player)
    wins = []
    for c, h in enumerate(pos.heights):
        if h >= H:
            continue
        bit = 1 << cell_index(c, h)
        if has_five(stones | bit):
            wins.append(c)
    return wins


def replay(moves: Iterable[int]) -> Position:
    pos = Position(0, 0, (0,) * W, X, 0, 0)
    for ply, col in enumerate(moves):
        if pos.winner:
            raise ValueError(f"نقلات بعد الفوز عند النقلة {ply + 1}")
        if pos.ply >= CELL_COUNT:
            raise ValueError("نقلات بعد امتلاء اللوحة")
        pos = apply_move(pos, int(col))
    return pos


def mirrored(pos: Position) -> Position:
    nx = no = 0
    new_h = [0] * W
    for c in range(W):
        mc = W - 1 - c
        new_h[mc] = pos.heights[c]
        for r in range(pos.heights[c]):
            old_bit = 1 << cell_index(c, r)
            new_bit = 1 << cell_index(mc, r)
            if pos.x & old_bit:
                nx |= new_bit
            elif pos.o & old_bit:
                no |= new_bit
    return Position(nx, no, tuple(new_h), pos.side, pos.ply, pos.winner)


def feature_indices(pos: Position, perspective: int) -> list[int]:
    own = pos.stones(perspective)
    opp = pos.stones(O if perspective == X else X)
    indices: list[int] = []
    for pat in PATTERNS:
        code = 0
        for k, p in enumerate(pat):
            bit = 1 << p
            if own & bit:
                value = 1
            elif opp & bit:
                value = 2
            else:
                c, r = cell_coord(p)
                value = 3 if r == pos.heights[c] else 0
            code |= value << (2 * k)
        indices.append(code)
    return indices


class NtupleModel:
    """One perspective-normalised N-tuple table, evaluated symmetrically."""
    def __init__(self) -> None:
        self.pattern_count = len(PATTERNS)
        self.weights = array("f", [0.0]) * (self.pattern_count * PATTERN_TABLE)
        self.trained_games = 0
        self.training_steps = 0
        self.version = 2

    @property
    def trained(self) -> bool:
        return self.trained_games > 0

    def clone(self) -> "NtupleModel":
        other = NtupleModel()
        other.weights = array("f", self.weights)
        other.trained_games = self.trained_games
        other.training_steps = self.training_steps
        return other

    def _raw_one_orientation(self, pos: Position, perspective: int) -> float:
        feats = feature_indices(pos, perspective)
        base = 0
        total = 0.0
        for idx in feats:
            total += self.weights[base + idx]
            base += PATTERN_TABLE
        return total

    def value(self, pos: Position, perspective: int) -> float:
        # Symmetric sum over direct and mirrored board; one scalar value in [-1, 1].
        total = (self._raw_one_orientation(pos, perspective) +
                 self._raw_one_orientation(mirrored(pos), perspective))
        return math.tanh(total)

    def afterstate_values_for_legal(self, pos: Position, perspective: int) -> dict[int, float]:
        """Evaluate every legal one-drop afterstate by updating only affected tuples.

        One drop changes at most two cell symbols in a column: the current landing cell
        (reachable-empty -> our stone) and the newly exposed cell (blocked-empty -> reachable).
        This incremental path makes self-play training much faster than rebuilding every tuple
        for every candidate column.
        """
        direct_features = feature_indices(pos, perspective)
        mirror_pos = mirrored(pos)
        mirror_features = feature_indices(mirror_pos, perspective)
        direct_base = 0.0
        mirror_base = 0.0
        base = 0
        for idx in direct_features:
            direct_base += self.weights[base + idx]
            base += PATTERN_TABLE
        base = 0
        for idx in mirror_features:
            mirror_base += self.weights[base + idx]
            base += PATTERN_TABLE
        base_total = direct_base + mirror_base
        values: dict[int, float] = {}

        def delta_for(features: list[int], landing: int, exposed: int | None) -> float:
            updates: dict[int, int] = {}
            for pat_index, slot in PATTERN_CELL_POSITIONS[landing]:
                updates[pat_index] = updates.get(pat_index, 0) - (2 << (2 * slot))
            if exposed is not None:
                for pat_index, slot in PATTERN_CELL_POSITIONS[exposed]:
                    updates[pat_index] = updates.get(pat_index, 0) + (3 << (2 * slot))
            delta = 0.0
            for pat_index, code_delta in updates.items():
                old_code = features[pat_index]
                new_code = old_code + code_delta
                if not 0 <= new_code < PATTERN_TABLE:
                    raise RuntimeError("Incremental tuple index escaped its table")
                offset = pat_index * PATTERN_TABLE
                delta += self.weights[offset + new_code] - self.weights[offset + old_code]
            return delta

        for col in legal_columns(pos):
            row = pos.heights[col]
            landing = cell_index(col, row)
            exposed = cell_index(col, row + 1) if row + 1 < H else None
            mirror_col = W - 1 - col
            mirror_landing = cell_index(mirror_col, row)
            mirror_exposed = cell_index(mirror_col, row + 1) if exposed is not None else None
            delta = delta_for(direct_features, landing, exposed)
            delta += delta_for(mirror_features, mirror_landing, mirror_exposed)
            bit = 1 << landing
            if has_five(pos.stones(perspective) | bit):
                values[col] = 1.0
            else:
                values[col] = math.tanh(base_total + delta)
        return values

    def update_afterstate(self, pos: Position, perspective: int, target: float,
                          alpha: float = 0.035) -> float:
        direct = feature_indices(pos, perspective)
        mirror = feature_indices(mirrored(pos), perspective)
        value = self.value(pos, perspective)
        delta = max(-2.0, min(2.0, target - value))
        grad = (1.0 - value * value)
        step = alpha * delta * grad  # active-feature SGD; raw summed readout matches N-tuple TD
        base = 0
        for idx in direct:
            weight_index = base + idx
            self.weights[weight_index] += step
            base += PATTERN_TABLE
        base = 0
        for idx in mirror:
            weight_index = base + idx
            self.weights[weight_index] += step
            base += PATTERN_TABLE
        return delta * delta

    def ema_from(self, online: "NtupleModel", tau: float = 0.15) -> None:
        if len(self.weights) != len(online.weights):
            raise ValueError("Model architecture mismatch in EMA update")
        if not 0.0 < tau <= 1.0:
            raise ValueError("tau must be in (0, 1]")
        try:
            import numpy as np  # optional acceleration; inference/training do not require it
            target_view = np.frombuffer(self.weights, dtype=np.float32)
            online_view = np.frombuffer(online.weights, dtype=np.float32)
            target_view *= (1.0 - tau)
            target_view += tau * online_view
        except Exception:
            # Portable fallback: a periodic hard target refresh. This is a valid
            # target-network update and avoids a slow 16.7M-entry Python EMA loop.
            self.weights = array("f", online.weights)
        self.trained_games = online.trained_games
        self.training_steps = online.training_steps

    def save(self, path: str | Path) -> None:
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(path.suffix + ".tmp")
        with tmp.open("wb") as f:
            f.write(MODEL_HEADER.pack(MODEL_MAGIC, W, H, self.pattern_count,
                                      TUPLE_SIZE, _PATTERN_SIG))
            f.write(struct.pack("<II", self.trained_games, self.training_steps))
            data = self.weights if self.weights.itemsize == 4 else array("f", self.weights)
            if os.sys.byteorder != "little":
                data = array("f", data)
                data.byteswap()
            data.tofile(f)
        tmp.replace(path)

    @classmethod
    def load(cls, path: str | Path) -> "NtupleModel":
        model = cls()
        path = Path(path)
        if not path.exists():
            return model
        try:
            with path.open("rb") as f:
                header = f.read(MODEL_HEADER.size)
                if len(header) != MODEL_HEADER.size:
                    return model
                magic, w, h, count, tuple_size, sig = MODEL_HEADER.unpack(header)
                if (magic != MODEL_MAGIC or w != W or h != H or
                        count != model.pattern_count or tuple_size != TUPLE_SIZE or
                        sig != _PATTERN_SIG):
                    return model
                meta = f.read(8)
                if len(meta) != 8:
                    return model
                model.trained_games, model.training_steps = struct.unpack("<II", meta)
                loaded = array("f")
                loaded.fromfile(f, model.pattern_count * PATTERN_TABLE)
                if os.sys.byteorder != "little":
                    loaded.byteswap()
                if len(loaded) != len(model.weights):
                    return cls()
                if f.read(1):
                    return cls()
                model.weights = loaded
        except (OSError, EOFError, struct.error):
            return cls()
        return model


def _line_value(count: int, own_drops: int, missing: int, direct_targets: int) -> float:
    base = (0.0, 1.2, 5.0, 23.0, 125.0, 0.0)[count]
    support_debt = max(0, own_drops - missing)
    tempo_cost = max(0, own_drops - 1)
    value = base / (1.0 + 0.42 * support_debt + 0.16 * tempo_cost)
    if count == 4:
        value += 210.0 if direct_targets else 48.0 / (1.0 + support_debt)
    elif count == 3 and direct_targets >= 2:
        value += 12.0
    elif count == 2 and direct_targets >= 2:
        value += 2.5
    return value


def strategic_heuristic(pos: Position, perspective: int) -> float:
    """A small, interpretable prior used for untrained fallback and tie-breaking."""
    own_bits = pos.stones(perspective)
    opp_bits = pos.stones(O if perspective == X else X)
    raw = 0.0
    own_targets: set[int] = set()
    opp_targets: set[int] = set()
    own_plans = opp_plans = 0
    for win in WINDOWS:
        own_count = opp_count = 0
        missing_by_col: dict[int, list[int]] = {}
        for p in win:
            bit = 1 << p
            if own_bits & bit:
                own_count += 1
            elif opp_bits & bit:
                opp_count += 1
            else:
                c, r = cell_coord(p)
                missing_by_col.setdefault(c, []).append(r)
        if own_count and opp_count:
            continue
        if own_count == 0 and opp_count == 0:
            continue
        count = own_count if own_count else opp_count
        drops = direct = 0
        for c, rows in missing_by_col.items():
            highest = max(rows)
            drops += max(0, highest - pos.heights[c] + 1)
            direct += sum(1 for r in rows if r == pos.heights[c])
        missing = 5 - count
        value = _line_value(count, drops, missing, direct)
        if own_count:
            raw += value
            if own_count >= 2:
                own_plans += 1
            if own_count == 4 and direct:
                own_targets.update(c for c, rows in missing_by_col.items()
                                   if pos.heights[c] in rows)
        else:
            raw -= 1.12 * value
            if opp_count >= 2:
                opp_plans += 1
            if opp_count == 4 and direct:
                opp_targets.update(c for c, rows in missing_by_col.items()
                                   if pos.heights[c] in rows)
    # Measured centrality only as a weak tie-breaker, not a win condition.
    center = 0.0
    for c, height in enumerate(pos.heights):
        if not height:
            continue
        weight = 1.0 - abs(c - 4) / 8.0
        own_n = sum(1 for r in range(height) if own_bits & (1 << cell_index(c, r)))
        center += weight * (own_n - (height - own_n)) * 0.35
    raw += center
    raw += 2.0 * max(0, len(own_targets) - 1)
    raw -= 2.5 * max(0, len(opp_targets) - 1)
    raw += 0.05 * min(own_plans, 12) - 0.06 * min(opp_plans, 12)
    return math.tanh(raw / 420.0)


def evaluate_afterstate(pos: Position, mover: int, model: NtupleModel) -> float:
    if pos.winner == mover:
        return 1.0
    if pos.winner and pos.winner != mover:
        return -1.0
    if pos.ply >= CELL_COUNT:
        return 0.0
    prior = strategic_heuristic(pos, mover)
    if not model.trained:
        return prior
    learned = model.value(pos, mover)
    # The learned policy dominates after training; the small prior resolves weakly learned ties.
    learned_share = 0.75 if model.trained_games < 2000 else 0.90
    return max(-0.999, min(0.999,
                           learned_share * learned + (1.0 - learned_share) * prior))


def _best_line(pos: Position, perspective: int) -> str:
    own = pos.stones(perspective)
    opp = pos.stones(O if perspective == X else X)
    best = -1.0
    best_coords = ""
    for win in WINDOWS:
        if any(opp & (1 << p) for p in win):
            continue
        count = sum(1 for p in win if own & (1 << p))
        if count == 0:
            continue
        coords = [f"{chr(65 + cell_coord(p)[0])}{cell_coord(p)[1] + 1}" for p in win]
        score = count * 10
        if score > best:
            best, best_coords = score, "-".join(coords)
    return best_coords


def choose_training_move(pos: Position, model: NtupleModel, rng,
                         epsilon: float = 0.10) -> int:
    """Greedy afterstate policy for training; exact immediate win/block guard."""
    legal = legal_columns(pos)
    mover = pos.side
    opponent = O if mover == X else X
    wins = winning_columns(pos, mover)
    if wins:
        return rng.choice(wins)
    opp_wins = winning_columns(pos, opponent)
    if len(opp_wins) == 1:
        return opp_wins[0]
    learned_values = model.afterstate_values_for_legal(pos, mover) if model.trained else {}
    scored: list[tuple[float, int]] = []
    safe_for_exploration: list[int] = []
    for col in legal:
        after = apply_move(pos, col)
        if after.winner == mover:
            return col
        opp_direct = winning_columns(after, opponent)
        if opp_direct:
            score = -1.0 - 0.05 * len(opp_direct)
        else:
            safe_for_exploration.append(col)
            own_direct = winning_columns(after, mover)
            if len(own_direct) >= 2:
                score = 0.999
            elif len(own_direct) == 1:
                score = 0.80
            else:
                score = learned_values.get(col, 0.0)
        scored.append((score, col))
    # Exploration is restricted to moves that do not hand the opponent an
    # immediate win. If all legal moves are unsafe, retain every legal option.
    if rng.random() < epsilon:
        return rng.choice(safe_for_exploration or legal)
    best = max(v for v, _ in scored)
    tied = [c for v, c in scored if v >= best - 1e-7]
    return rng.choice(tied)


def choose_move_v12(pos: Position, model: NtupleModel, time_budget: float = 5.5) -> dict:
    """Exact immediate tactics + learned afterstate evaluation + complete one-reply audit."""
    started = time.perf_counter()
    legal = legal_columns(pos)
    if not legal:
        raise ValueError("لا توجد نقلات قانونية")
    mover = pos.side
    opponent = O if mover == X else X

    wins = winning_columns(pos, mover)
    if wins:
        col = min(wins, key=lambda c: (abs(c - 4), c))
        return _result(pos, apply_move(pos, col), col, 1.0, started, 0,
                       "immediate-win", "فوز مباشر")

    opp_wins_now = winning_columns(pos, opponent)
    if len(opp_wins_now) == 1:
        col = opp_wins_now[0]
        after = apply_move(pos, col)
        # A unique immediate threat has exactly one legal landing-square block.
        return _result(pos, after, col, 0.92, started, 1,
                       "immediate-block", "صدّ فوز مباشر")

    deadline = started + max(0.25, min(5.75, time_budget))
    candidates: list[dict] = []
    nodes = 0

    # Phase 1: score all root moves before spending time on reply audits. This prevents
    # left-to-right column order from deciding which candidates receive deeper scrutiny.
    for col in legal:
        after = apply_move(pos, col)
        nodes += 1
        if after.winner == mover:
            return _result(pos, after, col, 1.0, started, nodes,
                           "immediate-win", "فوز مباشر")
        immediate_opp = winning_columns(after, opponent)
        own_direct = winning_columns(after, mover)
        if immediate_opp:
            base = -1.0 - 0.05 * len(immediate_opp)
            unsafe = True
        elif len(own_direct) >= 2:
            base, unsafe = 0.995, False
        else:
            base, unsafe = evaluate_afterstate(after, mover, model), False
        candidates.append({
            "col": col, "after": after, "base": base, "unsafe": unsafe,
            "immediateOpp": immediate_opp, "ownDirect": own_direct,
            "audited": False, "score": base, "worst": base,
            "repliesChecked": 0, "repliesExpected": len(legal_columns(after)),
            "forkReplies": 0, "forcedBlocks": 0,
        })

    # A guaranteed immediate fork after the move is decisive if the opponent has no
    # immediate win before its reply. The root candidate records this in ownDirect.
    forks = [c for c in candidates if len(c["ownDirect"]) >= 2 and not c["unsafe"]]
    if forks:
        forks.sort(key=lambda x: (x["base"], -abs(x["col"] - 4)), reverse=True)
        chosen = forks[0]
        return _result(pos, chosen["after"], chosen["col"], 0.995, started, nodes,
                       "immediate-fork", "تهديد فوز مزدوج لا يمكن إيقافه بنقلة واحدة")

    # Audit the most promising moves first. Each move receives the same complete legal
    # opponent reply set whenever the time budget allows.
    audit_order = sorted(candidates,
                         key=lambda x: (not x["unsafe"], x["base"], -abs(x["col"] - 4)),
                         reverse=True)
    for candidate in audit_order:
        if candidate["unsafe"]:
            candidate["score"] = candidate["base"]
            candidate["audited"] = True
            continue
        if time.perf_counter() >= deadline:
            break
        after = candidate["after"]
        reply_scores: list[float] = []
        for reply in legal_columns(after):
            if time.perf_counter() >= deadline:
                break
            reply_pos = apply_move(after, reply)
            nodes += 1
            candidate["repliesChecked"] += 1
            if reply_pos.winner == opponent:
                reply_scores.append(-1.0)
                continue
            # Our turn after the opponent's reply: a direct win ends the game next.
            our_wins = winning_columns(reply_pos, mover)
            if our_wins:
                reply_scores.append(0.995)
                continue
            # Two distinct immediate opponent winning columns cannot both be blocked.
            their_wins = winning_columns(reply_pos, opponent)
            if len(their_wins) >= 2:
                candidate["forkReplies"] += 1
                reply_scores.append(-0.98)
                continue
            if len(their_wins) == 1:
                # The single direct threat forces a block. Evaluate the resulting state,
                # including whether our block leaves a direct win for the opponent.
                block_pos = apply_move(reply_pos, their_wins[0])
                nodes += 1
                if block_pos.winner == mover:
                    reply_scores.append(1.0)
                    continue
                residual = winning_columns(block_pos, opponent)
                if residual:
                    reply_scores.append(-0.96)
                    continue
                our_futures = winning_columns(block_pos, mover)
                if len(our_futures) >= 2:
                    reply_scores.append(0.96)
                else:
                    candidate["forcedBlocks"] += 1
                    reply_scores.append(evaluate_afterstate(block_pos, mover, model) - 0.035)
                continue
            # No immediate forcing tactic: value the opponent's afterstate, then invert it.
            reply_scores.append(-evaluate_afterstate(reply_pos, opponent, model))

        expected = candidate["repliesExpected"]
        candidate["audited"] = candidate["repliesChecked"] == expected
        if reply_scores:
            reply_scores.sort()
            worst = reply_scores[0]
            mean_worst = sum(reply_scores[:min(3, len(reply_scores))]) / min(3, len(reply_scores))
            robust = 0.82 * worst + 0.18 * mean_worst
        else:
            worst = candidate["base"]
            robust = candidate["base"]
        candidate["worst"] = worst
        if not candidate["audited"]:
            # An incomplete audit must not look as trustworthy as a complete one.
            robust -= 0.06
        candidate["score"] = 0.12 * candidate["base"] + 0.88 * robust
        candidate["score"] += 0.008 * min(2, len(candidate["ownDirect"]))
        candidate["score"] -= 0.035 * candidate["forkReplies"]
        candidate["score"] -= 0.006 * candidate["forcedBlocks"]

    safe = [c for c in candidates if not c["unsafe"]]
    pool = safe if safe else candidates
    # Incomplete audits sort after equally valued complete audits.
    pool.sort(key=lambda c: (c["score"], c["audited"], -abs(c["col"] - 4), -c["col"]),
              reverse=True)
    chosen = pool[0]
    meta = {
        "unsafe": chosen["unsafe"],
        "opponentImmediateColumns": chosen["immediateOpp"],
        "forkReplies": chosen["forkReplies"],
        "forcedBlocks": chosen["forcedBlocks"],
        "worstReplyScore": round(chosen["worst"], 6),
        "repliesChecked": chosen["repliesChecked"],
        "repliesExpected": chosen["repliesExpected"],
        "auditComplete": chosen["audited"],
        "allRootMovesScored": len(candidates) == len(legal),
        "opponentHadPreexistingFork": len(opp_wins_now) >= 2,
    }
    if not safe:
        note = "أفضل مقاومة متاحة؛ توجد تهديدات فورية لا يمكن صدّها كلها"
    elif not chosen["audited"]:
        note = "أفضل تقدير متاح ضمن الوقت؛ تدقيق ردود الخصم غير مكتمل"
    else:
        note = "أفضل وضعية متعلمة بعد فحص ردود الخصم القانونية"
    engine = "gravity-ntuple-tdlambda-adversarial-v1.2.0" if model.trained else "gravity-ntuple-untrained-prior-v1.2.0"
    return _result(pos, chosen["after"], chosen["col"], chosen["score"],
                   started, nodes, engine, note, meta)


def _result(pos: Position, after: Position, col: int, score: float, started: float,
            nodes: int, engine: str, note: str, meta: dict | None = None) -> dict:
    row = pos.heights[col] + 1
    return {
        "move": col,
        "score": round(float(score), 6),
        "depth": "opponent-response-audit",
        "nodes": int(nodes),
        "qnodes": 0,
        "engine": engine,
        "thinkingMs": round((time.perf_counter() - started) * 1000.0, 2),
        "place": f"{chr(65 + col)}{row}",
        "targetLine": _best_line(after, pos.side),
        "decisionNote": note,
        "tactical": meta or {},
    }


def validate_history(moves: list[int]) -> Position:
    if not isinstance(moves, list) or len(moves) > CELL_COUNT:
        raise ValueError("سجل النقلات غير صالح")
    clean: list[int] = []
    for n, col in enumerate(moves, start=1):
        if isinstance(col, bool) or not isinstance(col, int) or not 0 <= col < W:
            raise ValueError(f"نقلة غير قانونية في الموضع {n}")
        clean.append(col)
    return replay(clean)


def model_status(model: NtupleModel, path: str | Path) -> dict:
    return {
        "architecture": "gravity-aware 8-cell N-tuple afterstate TD(lambda)",
        "trainedGames": model.trained_games,
        "trainingSteps": model.training_steps,
        "trained": model.trained,
        "patterns": model.pattern_count,
        "tupleSize": TUPLE_SIZE,
        "weightsFile": Path(path).name,
        "solver": False,
        "dfpn": False,
        "mcts": False,
        "humanGameLearning": False,
    }


def choose_move(pos: Position, model: NtupleModel, time_budget: float = 5.5) -> dict:
    """Live V16 decision path: deeper adversarial alpha-beta search."""
    from gravity_search import choose_move as adversarial_choose_move
    return adversarial_choose_move(pos, model, time_budget)
