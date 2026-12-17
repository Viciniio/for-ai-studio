"""Tests for the optional native C++ live-search backend."""
from pathlib import Path
import unittest

from gravity_brain import NtupleModel, validate_history
from gravity_native import NativeEngine

BASE = Path(__file__).resolve().parent
MODEL_PATH = BASE / "models" / "gravity_ntuple.bin"
BINARY_NAME = "gravity_native_engine.exe" if __import__("os").name == "nt" else "gravity_native_engine"
BINARY_PATH = BASE / BINARY_NAME


@unittest.skipUnless(BINARY_PATH.exists(), "optional native C++ backend was not built")
class NativeEngineTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.model = NtupleModel.load(MODEL_PATH)
        cls.engine = NativeEngine(BASE, MODEL_PATH)
        if not cls.engine.start():
            raise RuntimeError(f"native engine did not start: {cls.engine.status()}")

    @classmethod
    def tearDownClass(cls):
        cls.engine.close()

    def test_native_handshake_reads_existing_model(self):
        status = self.engine.status()
        self.assertTrue(status["available"], status)
        self.assertEqual(status["backend"], "native-cpp")
        self.assertEqual(self.model.trained_games, 665)

    def test_native_engine_finds_immediate_win_and_forced_block(self):
        winning = validate_history([0, 8, 1, 7, 2, 6, 3, 5])
        block = validate_history([8, 0, 8, 1, 7, 2, 7, 3])
        self.assertEqual(self.engine.choose_move(winning, self.model, 0.10)["move"], 4)
        self.assertEqual(self.engine.choose_move(block, self.model, 0.10)["move"], 4)

    def test_native_search_returns_legal_move_and_completed_depth(self):
        pos = validate_history([4, 3, 4, 5, 2, 6, 7, 1, 1])
        result = self.engine.choose_move(pos, self.model, 0.20)
        self.assertIn(result["move"], range(9))
        self.assertLess(pos.heights[result["move"]], 7)
        self.assertGreaterEqual(result["depth"], 1)
        self.assertGreater(result["nodes"], 0)
        self.assertTrue(result["tactical"]["native"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
