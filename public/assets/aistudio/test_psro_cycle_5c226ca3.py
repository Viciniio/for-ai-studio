from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import psro_cycle


class PSROCycleTests(unittest.TestCase):
    def test_candidate_from_each_round_enters_next_population_without_promotion(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            init = root / "champion.bin"
            init.write_bytes(b"fixed-champion")
            output = root / "psro"
            calls = []

            def fake_tournament(args):
                calls.append(list(args.model))
                args.out.write_text("{}", encoding="utf-8")
                return {"restricted_game_value": 0.5, "restricted_exploitability_gap": 0.0}

            def fake_train(meta_path, init_path, out_path, games, **kwargs):
                self.assertEqual(init_path, init)
                out_path.write_bytes(f"candidate-{len(calls)}".encode())
                return {"score": 0.5, "wins": 0, "losses": 0, "draws": games}

            args = type("Args", (), {
                "output_dir": output,
                "model": [init],
                "rounds": 2,
                "scripted": "attacker,defender",
                "games_per_pair": 2,
                "meta_iterations": 100,
                "seed": 1,
                "init_model": init,
                "response_games": 2,
                "alpha": 0.0003,
                "epsilon": 0.1,
                "save_every": 1,
            })()
            with patch.object(psro_cycle, "run_tournament", side_effect=fake_tournament), \
                 patch.object(psro_cycle, "train_response", side_effect=fake_train):
                result = psro_cycle.run_cycle(args)

            self.assertEqual(len(calls), 2)
            self.assertEqual(len(calls[0]), 1)
            self.assertEqual(len(calls[1]), 2)
            self.assertTrue(any("round_001_response.bin" in str(path) for path in calls[1]))
            self.assertIn("NOT_PROMOTED", result["promotion"])
            self.assertTrue((output / "cycle_summary.json").exists())
            self.assertEqual(init.read_bytes(), b"fixed-champion")


if __name__ == "__main__":
    unittest.main(verbosity=2)
