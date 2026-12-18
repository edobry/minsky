"""Offline Docker development tools, configured per task by agent.profile."""
from pathlib import Path
import contextlib, subprocess as sp, threading, time, json, re, shutil, io, tarfile
from agent.profile import Profile, DEV as DATA, ROOT, host

def delta(rc, out, known):
    """Remove at most one occurrence of each exact baseline line. Never hides a new line."""
    if rc not in (0,1,2) or (rc and not out.strip()):
        return rc or 1, out or 'Checker did not return diagnostics'
    lines = out.splitlines(keepends=True)
    for line in known.splitlines(keepends=True):
        if line in lines: lines.remove(line)
    return (rc or 1, ''.join(lines)) if lines else (0,'')

def command(profile:Profile, args):
    if args in (['check'],['typecheck']):
        return list(profile.check)
    if not 2<=len(args)<=12: raise ValueError('Specify a command and file paths')
    op,*files=args
    bases={'test':[r+'/' for r in profile.roots if r not in profile.editable] or ['test/'],
           'lint':[r+'/' for r in profile.editable],
           'dep':['node_modules/']}.get(op)
    if not bases or not all(any(p.startswith(b) for b in bases) and '..' not in p and re.fullmatch(r'[\w./@+-]+',p) for p in files):
        raise ValueError('Expected check, test <test file>, lint <source file> or dep node_modules/...')
    if op=='test':return [*profile.test,*files]
    if op=='lint':return [*profile.lint,*files]
    return ['head','-n','200',*files]

def executed_tests(profile:Profile, out):
    """Number of tests the runner reports as executed, or None if no summary was found."""
    if profile.runner=='jest':
        m=re.search(r'^Tests:.*?(\d+) total',out,re.M)
        return int(m.group(1)) if m else None
    if profile.runner=='mocha':
        m=re.search(r'"stats"\s*:\s*\{[^}]*"tests"\s*:\s*(\d+)',out)
        return int(m.group(1)) if m else None
    raise ValueError(profile.runner)

@contextlib.contextmanager
def instance(profile:Profile, revision=None):
    mounts=[]
    for rel,target in profile.mounts:
        src=host(rel)
        if not Path(src).exists(): raise RuntimeError(f'Missing development mount {rel}')
        mounts+=['-v',f'{src}:{target}:ro']
    env=[a for k,v in profile.env.items() for a in ('--env',f'{k}={v}')]
    cid=sp.check_output(['docker','run','--rm','-d','--pull','never','--platform','linux/amd64','--network','none','--memory','3g','--cpus','2','--label','minsky.harbor=development','--workdir','/app',*env,'--entrypoint','/bin/sleep',*mounts,profile.image,'2400'],text=True).strip()
    try:
        head=sp.check_output(['docker','exec',cid,'git','rev-parse','HEAD'],text=True).strip()
        expected=revision or profile.revision
        if expected and head!=expected: raise RuntimeError(f'Mismatched revision: image has {head}, profile records {expected}')
        yield cid
    finally:
        sp.run(['docker','stop','-t','1',cid],check=True,timeout=25,stdout=sp.DEVNULL)

class Bridge:
    def __init__(self,cid,d,log,profile:Profile):
        self.cid,self.d,self.log,self.profile=cid,d,log,profile
        self.queue=d/'.bench'
        self.previous=set()
        self.end=threading.Event()

    def sync(self):
        roots=tuple(r+'/' for r in self.profile.roots)
        def git(*args):
            return set(filter(None,sp.check_output(['git','-c','core.fsmonitor=false',*args,'--',*self.profile.roots],cwd=self.d).decode().split('\0')))
        changed=git('diff','--no-renames','--name-only','-z','HEAD')|git('ls-files','-oz','--exclude-standard')
        paths=changed|self.previous
        if paths:
            buf=io.BytesIO()
            missing=[]
            with tarfile.open(fileobj=buf,mode='w') as arc:
                for name in sorted(paths):
                    src=self.d/name
                    if src.resolve()!=src or not name.startswith(roots): raise ValueError('Unsafe source path')
                    if src.is_file():arc.add(src,arcname=name,recursive=False)
                    elif not src.exists():missing.append(name)
                    else:raise ValueError('Unexpected directory')
            if missing: sp.run(['docker','exec',self.cid,'rm','-f','--',*missing],check=True,timeout=10)
            sp.run(['docker','exec','-i',self.cid,'tar','--no-same-owner','-xf','-'],input=buf.getvalue(),check=True,timeout=10)
        self.previous=changed
        return sorted(changed)

    def invoke(self,args,via):
        start=time.monotonic()
        cmd=command(self.profile,args)
        files=self.sync()
        p=sp.run(['docker','exec',self.cid,*cmd],stdout=sp.PIPE,stderr=sp.STDOUT,text=True,errors='replace',timeout=300)
        rc,out=p.returncode,p.stdout
        check=args in (['check'],['typecheck'])
        if check:
            if via=='baseline' and out!=self.profile.baseline:raise RuntimeError('Unexpected baseline: '+out[:500])
            rc,out=delta(rc,out,self.profile.baseline)
        with self.log.open('a') as f:
            print(json.dumps(dict(task=self.profile.task,via=via,args=args,files=files,seconds=round(time.monotonic()-start,3),raw_rc=p.returncode,rc=rc,raw=p.stdout[:9000])),file=f)
        n=len(self.profile.baseline.splitlines())
        return rc,out[:12000] or (f'No new diagnostics. {n} recorded baseline line(s) excluded.\n' if check and not rc else 'Exit '+str(rc)+'\n')

    def serve(self):
        while not self.end.wait(.04):
            for req in self.queue.glob('*.req'):
                if not re.fullmatch('[a-f0-9-]{36}',req.stem) or req.is_symlink():continue
                try:
                    args,via=json.loads(req.read_text())
                    response=self.invoke(args,via)
                except Exception as exc:
                    response=(1,str(exc)[:500])
                    with self.log.open('a') as f:print(json.dumps({'failure':response[1]}),file=f)
                req.unlink()
                tmp=req.with_suffix('.tmp')
                with tmp.open('x') as f:json.dump(response,f)
                tmp.rename(req.with_suffix('.reply'))

    @contextlib.contextmanager
    def active(self):
        self.queue.mkdir()
        with (self.d/'.git/info/exclude').open('a') as f:f.write('\n/.bench/\n/dev\n')
        if self.profile.hook_typecheck:
            shim = self.d/'node_modules/.bin/tsgo'
            shim.parent.mkdir(parents=True)
            shutil.copy2(ROOT/'agent/dev',shim)
        if (self.d/'dev').exists():raise RuntimeError('Conflict with dev command')
        shutil.copy2(ROOT/'agent/dev',self.d/'dev')
        self.invoke(['check'],'baseline')
        runner=threading.Thread(target=self.serve,daemon=True)
        runner.start()
        try:yield
        finally:
            self.end.set()
            runner.join(310)

def prompt(profile:Profile):
    """Development instructions given to every arm for this task."""
    tests=' and '.join('./dev test '+t for t in profile.public_tests)
    check={'typescript':'project TypeScript','javascript':'ESLint over the editable sources'}[profile.language]
    n=len(profile.baseline.splitlines())
    return (f"An isolated, offline Docker development container has the task's installed dependencies and original tests. "
            f"From the checkout root use ./dev check ({check}; reports diagnostics beyond {n} recorded baseline line(s)), "
            f"./dev lint {profile.editable[0]}/path, ./dev dep node_modules/pkg/package.json, and ./dev test <test file>. "
            f"Your {', '.join(profile.roots)} edits sync automatically. Use these commands one at a time, directly, without wrappers or redirects. "
            f"After editing, run ./dev check and {tests} and review the results before finishing. "
            "Allow up to 300 seconds per test command. Additional grading tests are private. Do not edit the tools or configuration.")
