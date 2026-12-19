"""verify_dev star-imports agent.development; every free name it reads must resolve without running it (mt#5456).

mt#5445 dropped `DEV as DATA` from development's imports and nothing failed until verify_dev ran live.
"""
import ast, builtins, unittest
from pathlib import Path

from agent import development

SOURCE = Path(__file__).resolve().parent/'verify_dev.py'


class VerifyDevNames(unittest.TestCase):
    def test_every_free_name_resolves(self):
        tree = ast.parse(SOURCE.read_text())
        bound = set(dir(builtins)) | set(vars(development))
        for node in ast.walk(tree):
            if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
                bound.add(node.id)
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                bound.add(node.name)
                bound.update(a.arg for a in node.args.args + node.args.kwonlyargs) if not isinstance(node, ast.ClassDef) else None
            elif isinstance(node, ast.arg):
                bound.add(node.arg)
            elif isinstance(node, (ast.Import, ast.ImportFrom)):
                bound.update((a.asname or a.name).split('.')[0] for a in node.names)
            elif isinstance(node, ast.ExceptHandler) and node.name:
                bound.add(node.name)
        loads = {n.id for n in ast.walk(tree) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load)}
        self.assertEqual(loads - bound, set())


if __name__ == '__main__':
    unittest.main()
