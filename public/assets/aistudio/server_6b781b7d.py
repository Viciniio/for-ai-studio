#!/usr/bin/env python3
"""Local V16 Connect-5 server using deep gravity-aware adversarial search and the N-tuple evaluator."""
from __future__ import annotations
import json
import os
import threading
import time
import webbrowser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

from gravity_brain import (
    X, O, W, H, Position, NtupleModel, apply_move,
    model_status, validate_history,
)
from gravity_native import NativeEngine

BASE = Path(__file__).resolve().parent
HOST = os.environ.get("CONNECT5_HOST", "127.0.0.1")
PORT = int(os.environ.get("CONNECT5_PORT", "8765"))
MOVE_BUDGET_S = 5.75
MODEL_PATH = BASE / "models" / "gravity_ntuple.bin"
MODEL = NtupleModel.load(MODEL_PATH)
MODEL_LOCK = threading.Lock()
NATIVE_ENGINE = NativeEngine(BASE, MODEL_PATH)


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(BASE), **kwargs)

    def log_message(self, fmt, *args):
        print("HTTP:", fmt % args, flush=True)

    def _json(self, status: int, payload: dict):
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        path = urlparse(self.path).path
        if path in ("/api/health", "/api/model/status"):
            self._json(200, {
                "ok": True,
                "game": "gravity-connect-five-9x7",
                "ui": "V16",
                "maxMoveTimeMs": int(MOVE_BUDGET_S * 1000),
                "model": model_status(MODEL, MODEL_PATH),
                "engineBackend": NATIVE_ENGINE.status(),
            })
            return
        if path.startswith("/api/"):
            self._json(404, {"error": "endpoint not found"})
            return
        return super().do_GET()

    def do_POST(self):
        path = urlparse(self.path).path
        if path not in ("/api/move", "/api/game/end"):
            self._json(404, {"error": "endpoint not found"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0 or length > 64000:
                self._json(400, {"error": "حجم الطلب غير صالح"})
                return
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            moves = body.get("moves")
            if not isinstance(moves, list) or len(moves) > W * H:
                self._json(400, {"error": "سجل النقلات غير صالح"})
                return
            pos = validate_history(moves)
            if path == "/api/game/end":
                if not pos.winner and pos.ply < W * H:
                    self._json(400, {"error": "المباراة ليست منتهية"})
                    return
                self._json(200, {"ok": True, "winner": pos.winner, "draw": not pos.winner,
                                 "moves": pos.ply})
                return
            if pos.winner or pos.ply >= W * H:
                self._json(409, {"error": "المباراة منتهية بالفعل", "terminal": True})
                return
            cpu_side_name = body.get("cpuSide", "O")
            if cpu_side_name not in ("X", "O"):
                self._json(400, {"error": "cpuSide must be X or O"})
                return
            cpu_side = X if cpu_side_name == "X" else O
            if pos.side != cpu_side:
                self._json(409, {"error": "دور الكمبيوتر لا يطابق سجل النقلات؛ أعد بدء المباراة"})
                return
            with MODEL_LOCK:
                result = NATIVE_ENGINE.choose_move(pos, MODEL, MOVE_BUDGET_S)
            result["ok"] = True
            result["computerSide"] = cpu_side_name
            result["model"] = model_status(MODEL, MODEL_PATH)
            print(
                f"AI move={result['place']} side={cpu_side_name} ply={pos.ply} "
                f"score={result['score']} ms={result['thinkingMs']} nodes={result['nodes']} "
                f"engine={result['engine']} note={result['decisionNote']}", flush=True
            )
            self._json(200, result)
        except ValueError as exc:
            self._json(400, {"error": str(exc)})
        except Exception as exc:
            self._json(500, {"error": f"engine error: {type(exc).__name__}: {exc}"})


def main():
    httpd = ThreadingHTTPServer((HOST, PORT), Handler)
    url = f"http://{HOST}:{PORT}"
    print("Connect-5 V16 — Gravity Strategic Learner", flush=True)
    print(f"Board: {W}x{H}; win length: 5; legal columns: A-I", flush=True)
    native_ready = NATIVE_ENGINE.start()
    backend = NATIVE_ENGINE.status()
    print(f"Engine backend: {backend['backend']} ({backend.get('reason') or 'ready'})", flush=True)
    print("Engine: iterative-deepening alpha-beta + gravity tactical extensions + N-tuple evaluation", flush=True)
    print(f"Model: {MODEL_PATH} (trained games={MODEL.trained_games})", flush=True)
    print(f"Maximum move budget: {int(MOVE_BUDGET_S * 1000)}ms", flush=True)
    print(f"Open in your browser: {url}", flush=True)
    threading.Timer(0.8, lambda: webbrowser.open(url)).start()
    try:
        httpd.serve_forever(poll_interval=0.25)
    except KeyboardInterrupt:
        print("Stopping Connect-5 server...", flush=True)
    finally:
        httpd.server_close()
        NATIVE_ENGINE.close()


if __name__ == "__main__":
    main()
