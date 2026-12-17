#!/usr/bin/env python3
"""Export the canonical N-tuple pattern index used by the native C++ search."""
from pathlib import Path
from gravity_brain import PATTERNS, TUPLE_SIZE, _PATTERN_SIG

ROOT = Path(__file__).resolve().parent
OUTPUT = ROOT / "models" / "ntuple_patterns.bin"
SIGNATURE_OUTPUT = ROOT / "models" / "ntuple_patterns.bin.sig"

def main() -> None:
    raw = bytes(cell for pattern in PATTERNS for cell in pattern)
    expected = len(PATTERNS) * TUPLE_SIZE
    if len(raw) != expected:
        raise RuntimeError(f"pattern table size mismatch: {len(raw)} != {expected}")
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    tmp = OUTPUT.with_suffix(OUTPUT.suffix + ".tmp")
    tmp.write_bytes(raw)
    tmp.replace(OUTPUT)
    sig_tmp = SIGNATURE_OUTPUT.with_suffix(SIGNATURE_OUTPUT.suffix + ".tmp")
    sig_tmp.write_bytes(_PATTERN_SIG)
    sig_tmp.replace(SIGNATURE_OUTPUT)
    print(f"Wrote {expected} pattern bytes and SHA-256 signature to {OUTPUT}")

if __name__ == "__main__":
    main()
