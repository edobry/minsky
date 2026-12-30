"""Offline Docker development tools, configured per task by agent.profile."""
from pathlib import Path
import contextlib, subprocess as sp, threading, time, json, re, shutil, io, tarfile, platform, sys
from agent.profile import Profile, ROOT, host, dev_memory_mb, synced, under, colocated_test, PUBLIC_TEST
from agent import capacity, golang, js_profiles

# Deadline for one development command, as the agent sees it: invoke() kills the command after this long, the prompt
# states it, and agent/dev's client gives up 25 s later. task_preflight rejects a task whose public test run needs more.
COMMAND_SECONDS=300

# The development pilot's records: the control probe's logs, latest.job and the hook pin (mt#5457: verify_dev.py
# and pilot/dev/check_grader_types.py import this name, which no module defined, so both failed at import).
DATA = ROOT/'pilot/dev'


def delta(rc, out, known):
    """Remove at most one occurrence of each exact baseline line. Never hides a new line."""
    if rc not in (0,1,2) or (rc and not out.strip()):
        return rc or 1, out or 'Checker did not return diagnostics'
    lines = out.splitlines(keepends=True)
    for line in known.splitlines(keepends=True):
        if line in lines: lines.remove(line)
    return (rc or 1, ''.join(lines)) if lines else (0,'')

def counters(text):
    """'oom_kill 1\\npeak_bytes 5331120128\\nlimit_bytes max' -> {'oom_kill': 1, 'peak_bytes': 5331120128}."""
    out={}
    for line in text.splitlines():
        parts=line.split()
        if len(parts)==2 and parts[1].isdigit():out[parts[0]]=int(parts[1])
    return out

def crashed(rc, kills, memory):
    """Why a checker died instead of reporting, or None. Exit status and OOM counters decide, never the output."""
    mib=lambda k:f"{memory[k]/1048576:.0f} MiB" if k in memory else 'unknown'
    where=f"peak {mib('peak_bytes')} of a {mib('limit_bytes')} limit"
    if 'container_running' in memory:  # cgroup unreadable because the container itself exited
        where=f"container exited with {memory['container_exit']}, OOMKilled {bool(memory['container_oom_killed'])}"
    if kills>0:
        return f'Checker killed by the out-of-memory killer (exit {rc}, oom_kill {kills}, {where}). Infrastructure failure, not a diagnostic.'
    if memory.get('container_running')==0:  # stopped or removed under the checker, whatever docker exec returned
        return f'Development container is not running (exit {rc}, {where}). Infrastructure failure, not a diagnostic.'
    if rc<0 or rc>=128:
        return f'Checker terminated by signal (exit {rc}, {where}). Infrastructure failure, not a diagnostic.'
    return None

def command(profile:Profile, args):
    if args in (['check'],['typecheck']):
        return list(profile.check)
    if not 2<=len(args)<=12: raise ValueError('Specify a command and file paths')
    op,*files=args
    if profile.runner=='gotest':
        # Go tests sit beside their sources (mt#5466), so the root split below cannot tell them apart.
        if op not in ('test','lint') or not all('..' not in p and re.fullmatch(r'[\w./@+-]+',p) for p in files):
            raise ValueError('Expected check, test <path/x_test.go> or lint <path/x.go>')
        golang.check_files(op,files,profile.roots,profile.editable)
        return [*(profile.test if op=='test' else profile.lint),*files]
    # Tests that live beside the code (mt#5467) are accepted by the repository's runnable-test pattern. Such a
    # repository has no separate test root, and it gets no generic test/ fallback either.
    colocated=PUBLIC_TEST.get(getattr(profile,'repository',None)) is not None
    test_roots=[r+'/' for r in profile.roots if r not in profile.editable] or ([] if colocated else ['test/'])
    bases={'test':test_roots,
           'lint':[r+'/' for r in profile.editable],
           'dep':['node_modules/']}.get(op)
    located=(lambda p:colocated_test(profile,p)) if op=='test' else (lambda p:False)
    # JavaScript and TypeScript repositories (mt#5468) take a test file only if their public-test pattern matches it
    # under a synced root, with no test-root fallback: WebClients' Karma specs and tutanota's non-suite files under
    # test/ are not runnable by their test commands.
    js_test=op=='test' and getattr(profile,'repository',None) in js_profiles.PUBLIC_TEST
    placed=(lambda p:js_profiles.test_file(profile.repository,p,profile.roots)) if js_test else (lambda p:any(p.startswith(b) for b in bases) or located(p))
    if bases is None or not (bases or op=='test' and colocated) or not all(placed(p) and '..' not in p and re.fullmatch(r'[\w./@+-]+',p) for p in files):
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
    if profile.runner=='pytest':
        # Only tests whose body ran count (mt#5467): a collection error or a skip runs no test code, so a
        # run that only errors or skips reports 0 and the preflight rejects it as empty.
        counts=pytest_counts(out)
        return sum(counts.get(k,0) for k in ('passed','failed','xfailed','xpassed')) if counts else None
    if profile.runner=='gotest':
        return golang.executed(out)
    if profile.runner in js_profiles.RUNNERS:
        return js_profiles.executed_tests(profile.runner,out)
    raise ValueError(profile.runner)

def pytest_counts(out):
    """Outcome counts from pytest's final summary line ('2 failed, 10 passed, 1 skipped in 3.1s'), or {}."""
    lines=[l for l in out.splitlines() if re.search(r'\bin [\d.]+s\b',l) and re.search(r'\d+ (passed|failed|errors?|skipped|xfailed|xpassed)\b',l)]
    if not lines: return {}
    found=re.findall(r'(\d+) (passed|failed|errors?|skipped|xfailed|xpassed)\b',lines[-1])
    return {('error' if k.startswith('error') else k):int(n) for n,k in found}

@contextlib.contextmanager
def instance(profile:Profile, revision=None, memory=None, trial=None):
    """The task's development container. MEMORY (MiB) overrides the profile's limit for diagnostics only.

    TRIAL is the Harbor compose project of the trial it serves; the label pairs it with that trial's task
    container so Docker memory is charged once per trial (agent/capacity.py)."""
    mounts=[]
    for rel,target in profile.mounts:
        src=host(rel)
        if not Path(src).exists(): raise RuntimeError(f'Missing development mount {rel}')
        mounts+=['-v',f'{src}:{target}:ro']
    env=[a for k,v in profile.env.items() for a in ('--env',f'{k}={v}')]
    memory=memory or dev_memory_mb(profile)
    # mt#5445: admit the container only if its limit fits beside what Docker already holds, so parallel
    # trials (and any other process starting development containers) cannot overcommit the VM.
    labels=['--label',capacity.LABEL]+(['--label',f'{capacity.TRIAL_LABEL}={trial}'] if trial else [])
    if capacity.current_reservation():   # mt#5469: started under a reservation, so charged to it, not beside it
        labels+=['--label',f'{capacity.RESERVATION_LABEL}={capacity.current_reservation()}']
    with capacity.admitted(memory,capacity.admission_lock_path(),trial=trial):
        # No --rm: if the OOM killer takes the whole container, its exit state must survive for Bridge.cgroup to read.
        cid=sp.check_output(['docker','run','-d','--pull','never','--platform','linux/amd64','--network','none',f'--memory={memory}m','--cpus','2',*labels,'--workdir','/app',*env,'--entrypoint','/bin/sleep',*mounts,profile.image,'2400'],text=True,timeout=120).strip()
    try:
        head=sp.check_output(['docker','exec',cid,'git','rev-parse','HEAD'],text=True).strip()
        expected=revision or profile.revision
        if expected and head!=expected: raise RuntimeError(f'Mismatched revision: image has {head}, profile records {expected}')
        yield cid
    finally:
        sp.run(['docker','stop','-t','1',cid],timeout=25,stdout=sp.DEVNULL,stderr=sp.DEVNULL)  # already exited is fine
        sp.run(['docker','rm','-f',cid],check=True,timeout=25,stdout=sp.DEVNULL)

def hook_compiler():
    """Where the typecheck hooks look for their compiler, relative to a checkout: the hooks' TSGO_EXECUTABLE
    (.minsky/hooks/types.ts, moved by mt#6695). The stand-in is planted there; test_development evaluates the
    hooks' own value and fails if the two differ (mt#7018)."""
    arch={'arm64':'arm64','aarch64':'arm64','x86_64':'x64'}[platform.machine()]
    return Path(f'node_modules/@typescript/typescript-{sys.platform}-{arch}/lib/tsc')

class Bridge:
    def __init__(self,cid,d,log,profile:Profile,run=sp.run):
        self.cid,self.d,self.log,self.profile=cid,d,log,profile
        self.run=run  # docker exec of checker commands and cgroup reads; tests pass a fake container
        self.queue=d/'.bench'
        self.previous=set()
        self.end=threading.Event()
        self.oom_kills=0
        self.container_lost=False
        self.infra=[]  # checker crashes: infrastructure failures, never diagnostics

    def cgroup(self):
        """The container's cgroup memory counters (memory.events, plus peak and limit in bytes); {} if unreadable."""
        script='cat /sys/fs/cgroup/memory.events; echo peak_bytes $(cat /sys/fs/cgroup/memory.peak 2>/dev/null); echo limit_bytes $(cat /sys/fs/cgroup/memory.max)'
        try:
            p=self.run(['docker','exec',self.cid,'sh','-c',script],capture_output=True,text=True,timeout=20)
            if p.returncode==0:return counters(p.stdout)
            # The container itself died (the OOM killer can choose its init process): read its final state.
            p=self.run(['docker','inspect','--format','{{.State.Running}} {{.State.OOMKilled}} {{.State.ExitCode}}',self.cid],capture_output=True,text=True,timeout=20)
        except (OSError,sp.SubprocessError):
            return {}
        state=p.stdout.split() if p.returncode==0 else []
        if len(state)!=3:return {}
        return dict(container_running=int(state[0]=='true'),container_oom_killed=int(state[1]=='true'),container_exit=int(state[2]))

    def record(self,via,args,files,start,p,rc,memory,crash):
        with self.log.open('a') as f:
            print(json.dumps(dict(task=self.profile.task,via=via,args=args,files=files,seconds=round(time.monotonic()-start,3),raw_rc=p.returncode,rc=rc,raw=p.stdout[:9000],memory=memory,crash=crash)),file=f)

    def changes(self):
        """Paths under the synced roots that differ from HEAD or are untracked: what sync() sends next."""
        sync_roots=synced(self.profile)
        def git(*args):
            return set(filter(None,sp.check_output(['git','-c','core.fsmonitor=false',*args,'--',*sync_roots],cwd=self.d).decode().split('\0')))
        return git('diff','--no-renames','--name-only','-z','HEAD')|git('ls-files','-oz','--exclude-standard')

    def sync(self):
        sync_roots=synced(self.profile)
        changed=self.changes()
        paths=changed|self.previous
        if paths:
            buf=io.BytesIO()
            missing=[]
            with tarfile.open(fileobj=buf,mode='w') as arc:
                for name in sorted(paths):
                    src=self.d/name
                    if src.resolve()!=src or '..' in Path(name).parts or not under(name,sync_roots): raise ValueError('Unsafe source path')
                    if src.is_file():arc.add(src,arcname=name,recursive=False)
                    elif not src.exists():missing.append(name)
                    else:raise ValueError('Unexpected directory')
            if missing: sp.run(['docker','exec',self.cid,'rm','-f','--',*missing],check=True,timeout=10)
            sp.run(['docker','exec','-i',self.cid,'tar','--no-same-owner','-xf','-'],input=buf.getvalue(),check=True,timeout=10)
        self.previous=changed
        return sorted(changed)

    def new_kills(self,memory):
        """OOM kills not yet reported: the cgroup counter is cumulative, and a dead container's OOMKilled counts once."""
        kills=memory.get('oom_kill',self.oom_kills)-self.oom_kills
        self.oom_kills+=kills
        if memory.get('container_oom_killed') and not self.container_lost:kills=max(kills,1)
        self.container_lost=self.container_lost or memory.get('container_running')==0
        return kills

    def invoke(self,args,via):
        start=time.monotonic()
        cmd=command(self.profile,args)
        try:
            files=self.sync()
        except Exception as e:
            memory=self.cgroup()
            if memory.get('container_running')!=0:raise
            # The container died between commands: record its final state and any OOM kill as structured evidence.
            kills=self.new_kills(memory)
            crash=crashed(1,kills,memory)
            self.infra.append(crash)
            failed=sp.CompletedProcess(['sync'],1,f'{type(e).__name__}: {e}'[:500])
            self.record(via,args,[],start,failed,1,memory,crash)
            raise RuntimeError(crash)
        p=self.run(['docker','exec',self.cid,*cmd],stdout=sp.PIPE,stderr=sp.STDOUT,text=True,errors='replace',timeout=COMMAND_SECONDS)
        rc,out=p.returncode,p.stdout
        # mt#5445: read the exit status and the cgroup's OOM counters while the container still exists,
        # before any comparison, so a killed checker is reported as one even when it printed nothing.
        memory=self.cgroup()
        kills=self.new_kills(memory)
        crash=crashed(p.returncode,kills,memory)
        if crash:self.infra.append(crash)
        check=args in (['check'],['typecheck'])
        if check:
            if via=='baseline' and (crash or out!=self.profile.baseline):
                self.record(via,args,files,start,p,rc,memory,crash)
                raise RuntimeError(f'{crash or "Unexpected baseline (exit "+str(p.returncode)+")"}'+(': '+out[:500] if out else ' (no output)'))
            rc,out=delta(rc,out,self.profile.baseline)
        if crash:rc,out=rc or 1,crash+'\n'+out
        self.record(via,args,files,start,p,rc,memory,crash)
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
            shim = self.d/hook_compiler()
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

# The development prompt's protocol (mt#5470), recorded on every development trial and in its harness
# fingerprint. 'unguided-1' names no test file: the agent chooses which tests to run from the public
# checkout and the issue. Development trials recorded without a protocol ran the earlier guided prompt,
# which told the agent to run the existing test files the private grading patch modifies.
PROTOCOL='unguided-1'

def prompt(profile:Profile):
    """Development instructions given to every arm for this task. Nothing in them derives from the grading
    patch: profile.public_tests stays a private preflight control and is never shown to the agent."""
    check={'typescript':'project TypeScript','javascript':'ESLint over the editable sources',
           'python':'a Python syntax check over the editable sources',
           'go':'a Go syntax check over the Go sources'}[profile.language]
    dep=', ./dev dep node_modules/pkg/package.json' if profile.language in ('typescript','javascript') else ''
    n=len(profile.baseline.splitlines())
    go=(" ./dev test runs the whole package of the given _test.go file, and ./dev lint runs go vet on the package of a source file. "
        if profile.language=='go' else ' ')
    return (f"An isolated, offline Docker development container has the task's installed dependencies and original tests. "
            f"From the checkout root use ./dev check ({check}; reports diagnostics beyond {n} recorded baseline line(s)), "
            f"./dev lint {profile.editable[0]}/path{dep}, and ./dev test <test file>.{go}"
            f"Your {', '.join(synced(profile))} edits sync automatically. Use these commands one at a time, directly, without wrappers or redirects. "
            "After editing, run ./dev check and the tests you judge relevant, and review the results before finishing. "
            f"Allow up to {COMMAND_SECONDS} seconds per test command. Additional grading tests are private. Do not edit the tools or configuration.")
