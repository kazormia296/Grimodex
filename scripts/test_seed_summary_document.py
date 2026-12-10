import ast
from collections import Counter
import json
from pathlib import Path
import re
import unittest


TARGET_COLUMNS = {"codex_entries": "summary", "codex_entry_phases": "summary_override"}
CONVERTER = "seed_summary_document"


class SeedSummaryDocumentTest(unittest.TestCase):
    def test_preserves_null_and_empty(self):
        from seed_summary_document import seed_summary_document

        self.assertIsNone(seed_summary_document(None))
        self.assertEqual(seed_summary_document(""), "")

    def test_plain_text_round_trip_without_marks(self):
        from seed_summary_document import seed_summary_document

        for lines in (("  青🙂\r", "", " x\t ", ""), ("", ""), ('{"type":"doc"}',)):
            with self.subTest(lines=lines):
                plain = "\n".join(lines)
                doc = json.loads(seed_summary_document(plain))
                expected = [
                    {"type": "paragraph", "content": [{"type": "text", "text": line}]}
                    if line else {"type": "paragraph"}
                    for line in lines
                ]
                self.assertEqual(doc, {"type": "doc", "content": expected})
                recovered = "\n".join(
                    "".join(node["text"] for node in paragraph.get("content", []))
                    for paragraph in doc["content"]
                )
                self.assertEqual(recovered.encode("utf-8"), plain.encode("utf-8"))

    def test_ja_insert_bindings(self):
        self.check_insert_bindings("seed-sample-ja.py")

    def test_en_insert_bindings(self):
        self.check_insert_bindings("seed-sample-en.py")

    def check_insert_bindings(self, filename):
        try:
            tree = ast.parse(Path(__file__).with_name(filename).read_bytes(), filename)
        except SyntaxError as error:
            raise self.failureException(f"{filename}:{error.lineno}: AST parse failed") from None

        counts = Counter()
        missing = []
        allowed_references = set()
        bulk_calls = {
            node for function in tree.body
            if isinstance(function, ast.FunctionDef) and function.name == "_seed_bulk_content"
            for node in ast.walk(function) if isinstance(node, ast.Call)
        }
        for call in ast.walk(tree):
            if not (isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute)
                    and call.func.attr in ("execute", "executemany") and call.args):
                continue
            sql = call.args[0]
            prefix = sql.values[0] if isinstance(sql, ast.JoinedStr) else sql
            if not isinstance(prefix, ast.Constant) or not isinstance(prefix.value, str):
                continue
            head = re.match(r"\s*INSERT\s+INTO\s+(codex_entries|codex_entry_phases)\b", prefix.value, re.I)
            if not head:
                continue
            column = TARGET_COLUMNS[head[1].lower()]
            location = f"{filename}:{call.lineno}:{column}"
            self.assertIsInstance(sql, ast.Constant, location)
            parts = re.fullmatch(r"\s*\(([^()]*)\)\s*VALUES\s*\(([^()]*)\)\s*;?\s*",
                                 sql.value[head.end():], re.I)
            self.assertIsNotNone(parts, location)
            columns = [item.strip().lower() for item in parts[1].split(",")]
            placeholders = [item.strip() for item in parts[2].split(",")]
            self.assertTrue(columns.count(column) == 1 and placeholders == ["?"] * len(columns), location)
            self.assertTrue(len(call.args) == 2 and call.func.attr == "execute", location)
            params = call.args[1]
            self.assertIsInstance(params, ast.Tuple, location)
            self.assertTrue(len(params.elts) == len(placeholders)
                            and not any(isinstance(item, ast.Starred) for item in params.elts), location)
            value = params.elts[columns.index(column)]
            counts[(call in bulk_calls, column)] += 1
            if (isinstance(value, ast.Call) and isinstance(value.func, ast.Name)
                    and value.func.id == CONVERTER and len(value.args) == 1
                    and not value.keywords and not isinstance(value.args[0], ast.Starred)):
                allowed_references.add(value.func)
            else:
                missing.append(location)

        self.assertEqual(counts, {(False, "summary"): 16, (True, "summary"): 4,
                                  (False, "summary_override"): 3}, filename)
        self.assertFalse(missing, ", ".join(missing))
        extra = [f"{filename}:{node.lineno}" for node in ast.walk(tree)
                 if isinstance(node, ast.Name) and node.id == CONVERTER and node not in allowed_references]
        self.assertFalse(extra, ", ".join(extra))
        self.assertTrue(any(
            isinstance(node, ast.ImportFrom) and node.module == CONVERTER and node.level == 0
            and any(alias.name == CONVERTER and alias.asname is None for alias in node.names)
            for node in tree.body
        ), filename)
