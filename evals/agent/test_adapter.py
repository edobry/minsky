import tempfile,unittest,subprocess,json
from pathlib import Path
from agent.adapter import make_patch,prepare,validate

class Checks(unittest.TestCase):
    def test_scope(self):
        with tempfile.TemporaryDirectory() as td:
            d=Path(td)
            (d/'base.ts').write_text('original')
            (d/'component.test.ts').write_text('no')
            prepare(d)
            (d/'base.ts').write_text('edited')
            (d/'component.test.ts').write_text('yes')
            (d/'new.ts').write_text('added')
            (d/'.pilot-started').touch()
            (d/'.claude').mkdir()
            (d/'.claude/settings.json').write_text('{}')
            p=make_patch(d).decode()
            self.assertIn('+edited',p)
            self.assertIn('+added',p)
            self.assertNotIn('component.test.ts',p)
            self.assertNotIn('settings.json',p)
            self.assertNotIn('.pilot-started',p)
    def test_arms(self):
        with self.assertRaises(ValueError):validate('minsky',dict(hooks=0,mcp_tools=259))
        with self.assertRaises(ValueError):validate('stock',dict(hooks=1,mcp_tools=259))
        validate('stock',dict(hooks=0,mcp_tools=0))
        validate('minsky',dict(hooks=1,mcp_tools=259))

if __name__=='__main__':unittest.main()
