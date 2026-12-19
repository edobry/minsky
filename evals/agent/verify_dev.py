"""End-to-end positive and negative controls. No model calls."""
from agent.development import *
from agent.profile import load
from agent.adapter import prepare
from agent import harness_preflight as hp
import sys,tempfile,uuid
profile=load(sys.argv[1] if len(sys.argv)>1 else Path((ROOT/'task.path').read_text().strip()).name)
if not profile.hook_typecheck: sys.exit(f'{profile.task}: the installed hooks run TypeScript; this probe does not apply to {profile.language}')
log=DATA/'probe.jsonl'
log.write_text('')
with tempfile.TemporaryDirectory() as tm, instance(profile) as cid:
    d=Path(tm).resolve()/'sessions/task'
    d.mkdir(parents=True)
    tar=sp.check_output(['docker','exec',cid,'git','archive','HEAD'])
    with tarfile.open(fileobj=io.BytesIO(tar)) as t:t.extractall(d,filter='data')
    prepare(d)
    with Bridge(cid,d,log,profile).active():
        print('Ready',flush=True)
        def invoke(*args,expect=0):
            r=sp.run(['./dev',*args],cwd=d,text=True,capture_output=True,timeout=315)
            print(args,r.returncode,r.stdout[:150],r.stderr[:100],flush=True)
            assert r.returncode==expect
        invoke('check')
        invoke('lint',sp.check_output(['git','ls-files',profile.editable[0]],cwd=d,text=True).split()[0])
        for provider in ('claude','codex'):
            target=d/'src/bench-verify.ts'
            sid=str(uuid.uuid4())
            def hook(kind):
                # mt#5457: the hooks of this checkout, the same root hook_pin() hashes and client.ROOT stages from.
                path=hp.ROOT/f'.{provider}/hooks/typecheck-on-{kind}.ts'
                event='Stop' if kind=='stop' else 'PostToolUse'
                arg=[sys.executable,str(ROOT/'agent/instrument.py'),'hook',str(DATA/'hooks.log'),event,str(path)]
                r=sp.run(arg,cwd=d,input=json.dumps(dict(session_id=sid,cwd=str(d),tool_input=dict(file_path=str(target)))),text=True,capture_output=True,timeout=35)
                print(provider,kind,r.returncode,r.stdout[:200],r.stderr[:100],flush=True)
                return r.returncode,r.stdout
            assert hook('stop')[0]==0
            target.write_text("export const benchValue: number = 'wrong';\n")
            rc,out=hook('edit')
            assert rc==0 and 'TS2322' in out and 'bench-verify.ts' in out
            rc,out=hook('stop')
            assert rc==2 and 'TS2322' in out and json.loads(out)['decision']=='block'
            target.write_text("export const benchValue: number = 123;\n")
            assert hook('edit')==(0,'')
            assert hook('stop')[0]==0
            target.unlink()
        invoke('check')
        assert not sp.check_output(['git','status','--porcelain'],cwd=d)
        print('All controls passed',flush=True)
# The pin names the hook files these controls just passed against; dev_gate refuses once they change.
from agent import harness_preflight as hp
hp.HOOK_PIN.write_text(hp.hook_pin())
print(f'Pinned {hp.HOOK_PIN.name}:\n{hp.HOOK_PIN.read_text()}',end='',flush=True)
