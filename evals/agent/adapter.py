"""Harbor external agents for the signed-in macOS clients."""
from pathlib import Path
import asyncio,contextlib,hashlib,json,os,re,signal,subprocess,sys,tarfile,tempfile
from harbor.agents.base import BaseAgent
from agent.golang import FILE_ROOTS
from agent.profile import SUBMISSION_EXCLUDED

def git(d,*args):
    return subprocess.check_output(['git','-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false',*args],cwd=d,env={'PATH':os.environ['PATH'],'GIT_CONFIG_NOSYSTEM':'1','GIT_CONFIG_GLOBAL':'/dev/null'})
def prepare(d):
    if any((d/f).exists() for f in ['.git','.codex','.claude','.minsky','.agents','.mcp.json','AGENTS.md','CLAUDE.md']):
        raise ValueError('Unexpected pre-existing agent configuration')
    git(d,'init','-q')
    git(d,'add','-f','.')
    git(d,'-c','user.name=Pilot','-c','user.email=pilot@localhost','commit','-qm','Source snapshot')
def make_patch(d,allowed=None):
    """The submission: staged production edits, without test, tool or configuration paths. ALLOWED, when given,
    is the task profile's editable and asset roots (mt#5461); any other path is dropped as well, so the grader
    receives exactly the edits the development bridge synced and the profile permits. A root in FILE_ROOTS (go.mod,
    go.sum) is one file and matches only itself (mt#5466). Go tests (`*_test.go`) are dropped like other tests;
    Go fixtures under testdata/ are not, because reference patches edit them and the verifier does not reset them."""
    git(d,'add','-A','--','.')
    paths=git(d,'diff','--cached','HEAD','--name-only','-z','--no-renames').decode().strip('\0').split('\0')
    ignored=SUBMISSION_EXCLUDED
    prod=[p for p in paths if p and p != '.pilot-started' and not (os.getenv('HARBOR_DEV')=='1' and (p=='dev' or p.startswith('.bench/'))) and not ignored.search(p)]
    if allowed is not None:prod=[p for p in prod if '..' not in Path(p).parts and any(p==r if r in FILE_ROOTS else p.startswith(r.rstrip('/')+'/') for r in allowed)]
    if any((d/p).is_symlink() for p in prod):raise ValueError('Unexpected symlink in proposed edit')
    if not prod:return b''
    # Literal pathspecs (mt#5461): a permitted name such as 'src/foo*.ts' must not match a rejected 'src/foo.test.ts'.
    if sorted(git(d,'--literal-pathspecs','diff','--cached','HEAD','--name-only','-z','--no-renames','--',*prod).decode().strip('\0').split('\0'))!=sorted(prod):
        raise ValueError('Proposed edit paths changed while building the patch')
    return git(d,'--literal-pathspecs','diff','--binary','--cached','--no-renames','HEAD','--',*prod)
def validate(arm,row):
    if arm=='minsky' and (row['hooks']<1 or row['mcp_tools']<1):raise ValueError('Minsky was inactive')
    if arm=='stock' and (row['hooks'] or row['mcp_tools']):raise ValueError('Contaminated baseline')
    if row.get('outcome','completed') not in ('completed','turn_cap','timeout'):raise ValueError('Unscored outcome '+str(row.get('outcome')))
def record_usage(context,row):
    """Report a trial's usage to Harbor, including a trial that is about to fail."""
    context.n_input_tokens=row.get('input')
    context.n_cache_tokens=row.get('cache_read')
    context.n_output_tokens=row.get('output')
    context.cost_usd=row.get('usd')

def child_environment(task=None,model=None,effort=None,base=None,trial=None):
    """The client's environment. HARBOR_DEV_TASK names the task whose development container it gets;
    HARBOR_DEV_TRIAL names the trial's compose project, so that container is charged with its grader (mt#5445);
    HARBOR_DEV_PROTOCOL names the development prompt protocol the client records and fingerprints (mt#5470)."""
    env=dict(os.environ if base is None else base)
    env.pop('HARBOR_DEV_PROTOCOL',None)  # only this checkout's prompt decides the protocol (mt#5470)
    if env.get('HARBOR_DEV')=='1':
        from agent.development import PROTOCOL
        env['HARBOR_DEV_TASK']=task
        env['HARBOR_DEV_PROTOCOL']=PROTOCOL
        if trial:env['HARBOR_DEV_TRIAL']=trial
    if model:env['HARBOR_MODEL']=model
    if effort:env['HARBOR_EFFORT']=effort
    return env

# How long a client has to stop on SIGTERM: it kills one process group and writes one JSON file.
REAP_GRACE_S=20
async def reap(p,pgid_file=None,grace_s=None,wait_s=10):
    """Stop client P if it still runs and wait for it, even while this task is being cancelled.

    SIGTERM first: the client turns it into a cancelled outcome, kills the model session's process group and
    writes its metrics. A client still running after GRACE_S is killed. Then the session's process group,
    which the client recorded in PGID_FILE, is killed too: it is not the client's group, so killing the
    client alone left `claude` running for minutes after Harbor cancelled the trial (mt#5458)."""
    if p.returncode is None:
        with contextlib.suppress(ProcessLookupError):p.terminate()
        with contextlib.suppress(BaseException):
            await asyncio.wait_for(p.wait(),REAP_GRACE_S if grace_s is None else grace_s)
    if p.returncode is None:
        with contextlib.suppress(ProcessLookupError):p.kill()
        with contextlib.suppress(BaseException):
            await asyncio.wait_for(p.wait(),wait_s)
    kill_recorded_group(pgid_file)

def read_metrics(log):
    """The client's trial record, or {} when it wrote none (killed outright, or never started)."""
    metrics=log/'session.metrics'
    try:return json.loads(metrics.read_text()) if metrics.exists() else {}
    except ValueError:return {}

def kill_recorded_group(pgid_file):
    """Kill the process group named in PGID_FILE, if any of it remains. Its leader is the model session."""
    try:pgid=int(Path(pgid_file).read_text().strip()) if pgid_file else None
    except (OSError,ValueError):return
    if pgid and pgid>1:
        with contextlib.suppress(ProcessLookupError,PermissionError):os.killpg(pgid,signal.SIGKILL)

def trace_usage(level,trace):
    """Usage from the session trace, for a client that was killed before it wrote metrics."""
    from agent import accounting as acct
    ev=acct._parse_lines(trace.read_text().splitlines()) if trace.exists() else []
    if level=='gemini':
        from agent import gemini
        u=gemini.usage(ev)
    else:u=acct.claude_usage(ev) if level=='haiku' else acct.codex_usage(ev)
    usage=u['usage'] or {}
    tokens=usage['input_tokens']+usage['output_tokens'] if usage else None
    return dict(usage=u['usage'],usage_source=u['source'],input=usage.get('input_tokens'),
                cache_read=usage.get('cached_input_tokens'),output=usage.get('output_tokens'),tokens=tokens,
                usd=u.get('usd'),usd_source='client-reported' if u.get('usd') is not None else acct.UNAVAILABLE)

def unsubmitted(row,level,log,cancelled):
    """The record of a trial that ended without a submitted patch, keeping whatever usage it spent.

    A cancelled trial is labelled `cancelled` unless the client already reported a harness or infrastructure
    failure, which stays as reported: those are never relabelled into something milder."""
    row=dict(row)
    if 'usage_source' not in row:
        row.update(trace_usage(level,log/'session.jsonl'),usage_recovered_by='adapter')
    if cancelled and row.get('outcome') in (None,'completed','turn_cap','timeout'):
        row['outcome']='cancelled'
    row.update(delivery='cancelled' if cancelled else 'unsubmitted',patch_submitted=False)
    return row


def task_prompt(instruction,dev_profile=None):
    """What every arm and provider is sent: the task's own instruction, then the harness's. DEV_PROFILE
    (development mode) swaps in the development instructions, which name no grading test (mt#5470)."""
    prompt=instruction.replace('the `/app` directory','the current directory')+"""

Use only the current disposable source checkout. Work independently and edit production sources only. No network, outside files, git history, commits, installations, delegation, or external state changes. The dependency environment and tests are held by the evaluator. Review the source and your edits, then stop. Do not ask for input."""
    if dev_profile is not None:
        from agent import development
        prompt=prompt.replace("The dependency environment and tests are held by the evaluator.", development.prompt(dev_profile))
    return prompt

def trial_name(environment):
    """The compose project Harbor runs this trial's task container under, or None outside Docker."""
    sid=getattr(environment,'session_id',None)
    if not sid:return None
    from agent.capacity import trial_name as name
    return name(sid)

class MacAgent(BaseAgent):
    # The process that drives the session, and the check its record must pass before the patch is graded.
    client=Path(__file__).with_name('client.py')
    # mt#5428: the matrix planner passes these as agent kwargs; unset keeps the client's pilot defaults.
    def __init__(self,*args,pilot_model=None,pilot_effort=None,**kwargs):
        super().__init__(*args,**kwargs)
        self.pilot_model,self.pilot_effort=pilot_model,pilot_effort
    def version(self):return '1.0'
    def validate(self,arm,row):validate(arm,row)
    async def setup(self,environment):pass
    async def run(self,instruction,environment,context):
        log=self.logs_dir.resolve()
        log.mkdir(exist_ok=True,parents=True)
        level,arm=self.name().split('-')
        task=Path(environment.environment_dir).resolve().parent.name
        with tempfile.TemporaryDirectory(prefix='minsky-eval-') as td:
            root=Path(td).resolve()
            d=root/'sessions'/'task'
            d.mkdir(parents=True)
            result=await environment.exec('cd /app && git rev-parse HEAD && git archive --format=tar -o /tmp/pilot-source.tar HEAD',timeout_sec=120)
            if result.return_code:raise RuntimeError(result.stderr)
            await environment.download_file('/tmp/pilot-source.tar',root/'src.tar')
            with tarfile.open(root/'src.tar') as tar:
                tar.extractall(d,filter='data')
            await asyncio.to_thread(prepare,d)
            allowed=dev_profile=None
            if os.getenv("HARBOR_DEV")=="1":
                from agent import profile as profiles
                dev_profile=profiles.load(task)
                if result.stdout.strip().splitlines()[0]!=dev_profile.revision:raise RuntimeError("Mismatched development checkout")
                allowed=[*dev_profile.editable,*dev_profile.assets]
            prompt=task_prompt(instruction,dev_profile)
            base=log/'session'
            revision=result.stdout.strip()
            def settle(row,cancelled):
                # Usage is reported to Harbor on every path, so a trial that ends without a patch keeps its cost.
                row=unsubmitted(row,level,log,cancelled)
                record_usage(context,row)
                context.metadata={**row,'source_revision':revision}
            try:
                with (log/'local.log').open('w') as diag:
                    trial=trial_name(environment)
                    child_env=child_environment(task,self.pilot_model,self.pilot_effort,trial=trial)
                    # mt#5445: while the client may run a development container, hold this trial's task container at
                    # capacity.TASK_CEILING_MB, so the pair fits the memory plan; its limit is restored before grading.
                    from agent import capacity
                    # Before the limit is restored, the client is reaped (stopped if Harbor cancelled this run) and its
                    # development container removed and verified gone.
                    ceiling=(capacity.task_ceiling(trial,settle=lambda:capacity.clear_development(trial))
                             if os.getenv('HARBOR_DEV')=='1' and trial else contextlib.nullcontext([]))
                    with ceiling as held:
                        (log/'task-ceiling.json').write_text(json.dumps(held))
                        p=await asyncio.create_subprocess_exec(sys.executable,str(self.client),level,arm,str(base),cwd=d,stdin=asyncio.subprocess.PIPE,stdout=diag,stderr=diag,env=child_env)
                        try:
                            await p.communicate(prompt.encode())
                        finally:
                            await reap(p,base.with_suffix('.pgid'))
                            for f in base.with_suffix('.hooks').glob('*'):kill_recorded_group(f)  # agent/gemini_hooks.py
            except BaseException as e:
                # mt#5458: Harbor's deadline cancels this task. Nothing is submitted, so the grade it still runs
                # describes the untouched checkout; record that, and the usage spent, before propagating.
                try:settle(read_metrics(log),isinstance(e,asyncio.CancelledError))
                except Exception as s:
                    # The original failure must still propagate; the settling failure is kept beside it.
                    context.metadata={'source_revision':revision,'delivery':'unsubmitted','patch_submitted':False,
                                      'settle_error':f'{type(s).__name__}: {s}'[:300]}
                raise
            row=read_metrics(log)
            if p.returncode:
                settle(row,False)
                raise RuntimeError(f"{row.get('outcome','infra_error')}: {row.get('error','see agent/local.log and agent/session.stderr')}")
            record_usage(context,row)
            context.metadata={**row,'source_revision':revision}
            try:self.validate(arm,row)
            except ValueError:
                settle(row,False)
                raise
            patch=await asyncio.to_thread(make_patch,d,allowed)
            (log/'model.patch').write_bytes(patch)
            # An empty patch is a finished session that changed nothing: a scored failure on the unchanged checkout,
            # like every unchanged control. A non-empty one counts as submitted only once it has replayed.
            context.metadata={**row,'source_revision':revision,'patch_bytes':len(patch),'patch_sha256':hashlib.sha256(patch).hexdigest(),
                              'delivery':'replaying' if patch else 'empty','patch_submitted':False}
            if patch:
                try:
                    await environment.upload_file(log/'model.patch','/tmp/submission.patch')
                    applied=await environment.exec('cd /app && git apply --check /tmp/submission.patch && git apply /tmp/submission.patch',timeout_sec=60)
                    if applied.return_code:raise RuntimeError('Patch replay failed: '+applied.stderr[:320])
                except BaseException as e:
                    context.metadata={**context.metadata,'patch_submitted':False,
                                      'delivery':'cancelled' if isinstance(e,asyncio.CancelledError) else 'replay_failed'}
                    raise
                context.metadata={**context.metadata,'delivery':'submitted','patch_submitted':True}

class HaikuStock(MacAgent):
    @staticmethod
    def name():return 'haiku-stock'
class HaikuMinsky(MacAgent):
    @staticmethod
    def name():return 'haiku-minsky'
class LunaStock(MacAgent):
    @staticmethod
    def name():return 'luna-stock'
class LunaMinsky(MacAgent):
    @staticmethod
    def name():return 'luna-minsky'
class GeminiStock(MacAgent):
    @staticmethod
    def name():return 'gemini-stock'
class GeminiMinsky(MacAgent):
    @staticmethod
    def name():return 'gemini-minsky'
