"""Create a real local Minsky project and a private disposable pgvector service."""
import os,sys,shutil,subprocess as sp,time,secrets
from pathlib import Path
from contextlib import contextmanager,nullcontext
try:from cgroup import cgroup,confirm_removed
except ImportError:from agent.cgroup import cgroup,confirm_removed  # imported as a package by tests
F=Path(__file__).resolve().parent
# Limit of the disposable database, swap included. Its files are on tmpfs, which counts against the same limit.
# The paired client's database for the same image has this limit too (agent/paired_client_service.py).
DATABASE_MB=512
# What the database container runs. PostgreSQL ends by itself after 1800 s (a client session, 1100 s by default, with its
# setup and last checks), or 10 s before $1, the time its development container ends, if that is earlier. Both times are
# on Docker's clock and read when the container starts, so a slow start cannot make it outlive the other. `timeout`
# becomes the first process: the limit holds without this program. SIGINT is PostgreSQL's fast shutdown, also what
# `docker stop` sends for this image, and timeout passes it on; a SIGTERM would wait for connected clients.
SERVE="""left=1800
if [ "$1" -gt 0 ]; then
  room=$(($1 - $(date +%s) - 10))
  if [ "$room" -lt "$left" ]; then left=$room; fi
fi
if [ "$left" -lt 300 ]; then echo "The development container ends too soon for a database session" >&2; exit 1; fi
exec timeout -s INT -k 10 "$left" docker-entrypoint.sh postgres"""
COUNTERS=('oom_kill','peak_bytes','limit_bytes')

class Database:
    """The running disposable database. A trial asks it, after the session, whether the limit was reached."""
    def __init__(self,cid,run=sp.run):
        self.cid,self.run=cid,run

    def memory(self):
        """Its memory counters. `unreadable` names those that could not be read, beside whatever else is known; a missing
        one is never shown as zero. A container that is gone has container_running 0."""
        found=cgroup(self.cid,self.run)
        if not found:
            # --rm removes a dead container at once, so there is no final state left to inspect.
            try:p=self.run(['docker','ps','-q','--no-trunc','--filter',f'id={self.cid}'],capture_output=True,text=True,timeout=20)
            except (OSError,sp.SubprocessError):p=None
            if p and p.returncode==0 and not p.stdout.strip():found=dict(container_running=0)
        missing=[k for k in COUNTERS if k not in found]
        return {**found,'unreadable':missing} if missing else found

def database_failure(memory):
    """Why the session's database counts as an infrastructure failure, or None."""
    if memory.get('oom_kill') or memory.get('container_oom_killed'):
        why=f'killed for memory at its {DATABASE_MB} MiB limit'
    elif memory.get('container_running')==0:why='no longer running after the session'
    else:return None
    return f'Disposable database {why}: {memory}'

@contextmanager
def database(password,env,labels=(),admission=nullcontext,until=None):
    """A running disposable database's container id. LABELS say what it is charged to, and it starts inside ADMISSION():
    see capacity.companion. UNTIL is when the development container it serves ends, in seconds on Docker's clock."""
    with admission():
        db=sp.check_output(['docker','run','--pull','never','-d','--rm','--label','minsky.harbor=pilot',*labels,f'--memory={DATABASE_MB}m',f'--memory-swap={DATABASE_MB}m','--cpus','1','--tmpfs','/var/lib/postgresql/data','-e','POSTGRES_PASSWORD','-p','127.0.0.1::5432','--entrypoint','sh','pgvector/pgvector:pg17','-c',SERVE,'sh',str(until or 0)],env=dict(env,POSTGRES_PASSWORD=password),text=True,timeout=120).strip()
    try:yield db
    finally:
        sp.run(['docker','stop','-t','2',db],stdout=sp.DEVNULL,stderr=sp.DEVNULL,timeout=30)  # already gone is fine
        confirm_removed(db)

@contextmanager
def project(d,level,env,**serving):
    """A Minsky project for this checkout, on its own disposable database. SERVING is passed to database()."""
    root=d.parent.parent
    home=root/'minsky-home'
    home.mkdir(mode=0o700)
    scratch=root/'init'
    scratch.mkdir()
    client='claude-code' if level=='haiku' else 'codex'
    password=secrets.token_hex(20)
    with database(password,env,**serving) as db:
        port=sp.check_output(['docker','port',db,'5432/tcp'],text=True).strip().split(':')[-1]
        for _ in range(60):
            if sp.run(['docker','exec',db,'pg_isready','-U','postgres','-h','127.0.0.1'],stdout=sp.DEVNULL).returncode==0:break
            time.sleep(.5)
        else:raise RuntimeError('Disposable database did not start')
        args=['/usr/bin/sandbox-exec','-f',str(F/'local.sb'),shutil.which('minsky')]
        repo=['--client',client,'--repo',str(scratch)]
        sp.run(['git','init','-q'],cwd=scratch,check=True)
        for op in [['init',*repo,'--mcp','false','--backend','minsky'],['setup',*repo,'--connection-string',f'postgresql://postgres:{password}@127.0.0.1:{port}/postgres','--yes']]:
            p=sp.run(args+op,cwd=scratch,stdin=sp.DEVNULL,env=dict(env,HOME=str(home)),capture_output=True,text=True,timeout=90)
            if p.returncode:raise RuntimeError('Minsky setup failed '+(p.stdout+p.stderr).replace(password,'redacted')[-450:])
        config=d/'.minsky'
        config.mkdir(exist_ok=True)
        for f in ['config.yaml','config.local.yaml']:
            data=(scratch/'.minsky'/f).read_text().replace(str(scratch),str(d))
            if password in data:raise RuntimeError('Unexpected credentials in workspace config')
            (config/f).write_text(data)
        assert password in (home/'.config/minsky/config.yaml').read_text()
        yield Database(db)
