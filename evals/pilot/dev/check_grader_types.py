"""Diagnostic only. All clients have exited before applying the upstream test patch."""
import sys
from pathlib import Path
sys.path.insert(0,str(Path.cwd()))
from agent.development import DATA, instance, command, delta
from agent.profile import load
from concurrent.futures import ThreadPoolExecutor
import json,subprocess as sp,hashlib
job=Path('jobs')/(DATA/'latest.job').read_text().strip()
profile=load(Path('task.path').read_text().strip())
test=(profile.path/'tests/test_patch.patch').read_bytes()
ds=list(job.glob('instance*/agent'))
assert len(ds)==4 and all((d/'session.metrics').exists() and (d/'model.patch').exists() for d in ds)
def check(d):
    model=json.loads((d.parent/'config.json').read_text())['agent']['import_path'].split(':')[-1]
    with instance(profile) as cid:
        patch=(d/'model.patch').read_bytes()
        for diff in [patch,test]:
            sp.run(['docker','exec','-i',cid,'git','apply','-'],input=diff,check=True,timeout=20)
        p=sp.run(['docker','exec',cid,*command(profile,['check'])],stdout=sp.PIPE,stderr=sp.STDOUT,text=True,timeout=150)
        rc,out=delta(p.returncode,p.stdout,profile.baseline)
        print(model,p.returncode,rc,out[:190],flush=True)
        return dict(name=model,patch=hashlib.sha256(patch).hexdigest(),raw=p.stdout,raw_rc=p.returncode,new=out,rc=rc)
with ThreadPoolExecutor(2) as pool:
    results=list(pool.map(check,ds))
(DATA/'grader-types.json').write_text(json.dumps(results,indent=2)+'\n')
