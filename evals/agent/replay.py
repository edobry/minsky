"""Recheck the first Claude treatment with its empty boot marker removed."""
from pathlib import Path
from harbor.agents.base import BaseAgent
import hashlib
class Replay(BaseAgent):
    @staticmethod
    def name():return 'replay'
    def version(self):return '1.0'
    async def setup(self,environment):pass
    async def run(self,instruction,environment,context):
        patch=Path(__file__).resolve().parents[1]/'pilot'/'source-only.patch'
        await environment.upload_file(patch,'/tmp/replay.patch')
        applied=await environment.exec('cd /app && git apply --check /tmp/replay.patch && git apply /tmp/replay.patch')
        if applied.return_code:raise RuntimeError(applied.stderr)
        context.metadata={'sha256':hashlib.sha256(patch.read_bytes()).hexdigest()}
