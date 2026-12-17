from __future__ import annotations
import unittest
from qdimacs_audit import audit_qdimacs_text


class QDIMACSAuditTests(unittest.TestCase):
    def test_valid_formula(self):
        result = audit_qdimacs_text("p cnf 3 2\ne 1 0\na 2 0\ne 3 0\n1 -2 0\n2 3 0\n")
        self.assertEqual(result.variables, 3)
        self.assertEqual(result.clauses, 2)
        self.assertEqual(result.quantified_variables, 3)
        self.assertEqual(result.quantifier_blocks, 3)

    def test_missing_quantifier_variable_rejected(self):
        with self.assertRaises(ValueError):
            audit_qdimacs_text("p cnf 2 1\ne 1 0\n1 2 0\n")

    def test_duplicate_quantifier_variable_rejected(self):
        with self.assertRaises(ValueError):
            audit_qdimacs_text("p cnf 1 1\ne 1 0\na 1 0\n1 0\n")

    def test_bad_clause_count_rejected(self):
        with self.assertRaises(ValueError):
            audit_qdimacs_text("p cnf 1 2\ne 1 0\n1 0\n")

    def test_out_of_range_literal_rejected(self):
        with self.assertRaises(ValueError):
            audit_qdimacs_text("p cnf 1 1\ne 1 0\n2 0\n")


if __name__ == "__main__":
    unittest.main(verbosity=2)
