#!/usr/bin/env python3
"""Persistent bridge to the optional native C++ search process."""
from __future__ import annotations

import atexit
import os
import subprocess
import threading
import time
from pathlib import Path

from gravity_brain import Position, NtupleModel, apply_move, _result
from gravity_search import choose_move as python_choose_move


class NativeEngine:
    def __init__(self, base_dir: str | Path, model_path: str | Path):
        self.base_dir = Path(base_dir).resolve()
        self.model_path = Path(model_path).resolve()
        exe = "gravity_native_engine.exe" if os.name == "nt" else "gravity_native_engine"
        self.binary_path = self.base_dir / exe
        self.pattern_path = self.base_dir / "models" / "ntuple_patterns.bin"
        self.process: subprocess.Popen[str] | None = None
        self.lock = threading.Lock()
        self.ready = False
        self.failure_reason = "not-started"
        self.tt_memory_mb = 0
        self.tt_capacity = 0
        atexit.register(self.close)

    def _ensure_patterns(self) -> None:
        from build_native_assets import main as build_patterns
        signature_path = self.pattern_path.with_suffix(self.pattern_path.suffix + ".sig")
        if (not self.pattern_path.exists() or self.pattern_path.stat().st_size != 256 * 8 or
                not signature_path.exists() or signature_path.stat().st_size != 32):
            build_patterns()

    def start(self) -> bool:
        with self.lock:
            return self._start_locked()

    def _start_locked(self) -> bool:
        if self.ready and self.process is not None and self.process.poll() is None:
            return True
        if not self.binary_path.exists():
            self.failure_reason = "native-binary-not-found"
            return False
        if not self.model_path.exists():
            self.failure_reason = "model-file-not-found"
            return False
        try:
            self._ensure_patterns()
            self.process = subprocess.Popen(
                [str(self.binary_path), str(self.model_path), str(self.pattern_path)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                text=True,
                encoding="ascii",
                errors="replace",
                bufsize=1,
            )
            assert self.process.stdout is not None
            ready_line = self.process.stdout.readline().strip()
            if not ready_line.startswith("READY "):
                self.failure_reason = f"bad-native-handshake:{ready_line[:100]}"
                self.close()
                return False
            ready_parts = ready_line.split()
            if len(ready_parts) >= 5:
                self.tt_memory_mb = int(ready_parts[3])
                self.tt_capacity = int(ready_parts[4])
            self.ready = True
            self.failure_reason = ""
            return True
        except Exception as exc:
            self.failure_reason = f"native-start-failed:{type(exc).__name__}:{exc}"
            self.close()
            return False

    def choose_move(self, pos: Position, model: NtupleModel,
                    time_budget: float = 5.5) -> dict:
        started = time.perf_counter()
        with self.lock:
            if self._start_locked():
                try:
                    assert self.process is not None
                    assert self.process.stdin is not None
                    assert self.process.stdout is not None
                    budget_ms = max(50, min(5500, int(float(time_budget) * 1000)))
                    request = f"{pos.x:x} {pos.o:x} {pos.side} {budget_ms}\n"
                    self.process.stdin.write(request)
                    self.process.stdin.flush()
                    line = self.process.stdout.readline().strip()
                    parts = line.split()
                    if len(parts) not in (7, 10) or parts[0] == "ERR":
                        raise RuntimeError(f"bad-native-response:{line[:160]}")
                    move = int(parts[0])
                    score = float(parts[1])
                    depth = int(parts[2])
                    nodes = int(parts[3])
                    qnodes = int(parts[4])
                    native_ms = float(parts[5])
                    tt_entries = int(parts[6])
                    tt_hits = int(parts[7]) if len(parts) >= 10 else 0
                    tt_collisions = int(parts[8]) if len(parts) >= 10 else 0
                    tt_memory_mb = int(parts[9]) if len(parts) >= 10 else self.tt_memory_mb
                    if move not in range(9) or move not in [c for c, h in enumerate(pos.heights) if h < 7]:
                        raise RuntimeError(f"native-returned-illegal-column:{move}")
                    after = apply_move(pos, move)
                    result = _result(
                        pos, after, move, score, started, nodes,
                        "gravity-native-minimax-alpha-beta-v1.5.1-zobrist-tt",
                        "محرك C++: بحث خصومي متعدد النقلات مع تقييم N-tuple",
                        {
                            "native": True,
                            "completedDepth": depth,
                            "transpositionEntries": tt_entries,
                            "transpositionHits": tt_hits,
                            "transpositionCollisions": tt_collisions,
                            "transpositionMemoryMB": tt_memory_mb,
                            "transpositionCapacity": self.tt_capacity,
                            "quiescenceNodes": qnodes,
                            "timeBudgetMs": budget_ms,
                            "proofStatus": "not-a-full-game-proof",
                        },
                    )
                    result["thinkingMs"] = round(native_ms, 2)
                    result["depth"] = depth
                    result["qnodes"] = qnodes
                    result["engine"] = "gravity-native-minimax-alpha-beta-v1.5.1-zobrist-tt"
                    return result
                except Exception as exc:
                    self.failure_reason = f"native-request-failed:{type(exc).__name__}:{exc}"
                    self.close()
        result = python_choose_move(pos, model, time_budget)
        result.setdefault("tactical", {})
        result["tactical"]["nativeFallback"] = True
        result["tactical"]["nativeFallbackReason"] = self.failure_reason
        return result

    def status(self) -> dict:
        alive = self.ready and self.process is not None and self.process.poll() is None
        return {"available": alive, "backend": "native-cpp" if alive else "python-fallback",
                "transpositionMemoryMB": self.tt_memory_mb if alive else 0,
                "transpositionCapacity": self.tt_capacity if alive else 0,
                "reason": self.failure_reason or None}

    def close(self) -> None:
        proc = self.process
        self.process = None
        self.ready = False
        if proc is not None:
            try:
                if proc.poll() is None:
                    if proc.stdin:
                        proc.stdin.write("QUIT\n")
                        proc.stdin.flush()
                    proc.terminate()
                    proc.wait(timeout=1.0)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
            for stream in (proc.stdin, proc.stdout, proc.stderr):
                if stream is not None:
                    try:
                        stream.close()
                    except Exception:
                        pass

