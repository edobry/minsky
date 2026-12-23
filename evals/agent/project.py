"""Create a real local Minsky project and a private disposable pgvector service."""
import os,sys,shutil,subprocess as sp,time,secrets
from pathlib import Path
from contextlib import contextmanager
F=Path(__file__).resolve().parent

@contextmanager
def project(d,level,env):
    root=d.parent.parent
    home=root/'minsky-home'
    home.mkdir(mode=0o700)
    scratch=root/'init'
    scratch.mkdir()
    client='claude-code' if level=='haiku' else 'codex'
    password=secrets.token_hex(20)
    db=sp.check_output(['docker','run','--pull','never','-d','--rm','--label','minsky.harbor=pilot','--tmpfs','/var/lib/postgresql/data','-e','POSTGRES_PASSWORD','-p','127.0.0.1::5432','pgvector/pgvector:pg17'],env=dict(env,POSTGRES_PASSWORD=password),text=True).strip()
    try:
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
        yield
    finally:
        sp.run(['docker','stop','-t','2',db],stdout=sp.DEVNULL,check=True,timeout=30)
