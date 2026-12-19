"""Harbor external agents for the signed-in macOS clients."""
from pathlib import Path
import asyncio,contextlib,hashlib,json,os,re,subprocess,sys,tarfile,tempfile
from harbor.agents.base import BaseAgent

def git(d,*args):
    return subprocess.check_output(['git','-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false',*args],cwd=d,env={'PATH':os.environ['PATH'],'GIT_CONFIG_NOSYSTEM':'1','GIT_CONFIG_GLOBAL':'/dev/null'})
def prepare(d):
    if any((d/f).exists() for f in ['.git','.codex','.claude','.minsky','.agents','.mcp.json','AGENTS.md','CLAUDE.md']):
        raise ValueError('Unexpected pre-existing agent configuration')
    git(d,'init','-q')
    git(d,'add','-f','.')
    git(d,'-c','user.name=Pilot','-c','user.email=pilot@localhost','commit','-qm','Source snapshot')
def make_patch(d):
    git(d,'add','-A','--','.')
    paths=git(d,'diff','--cached','HEAD','--name-only','-z','--no-renames').decode().strip('\0').split('\0')
    ignored=re.compile(r'(^|/)(\.claude|\.codex|\.agents|\.minsky|node_modules|__tests__|tests?|specs?|fixtures|__snapshots__)(/|$)|(^|/)(CLAUDE|AGENTS)\.md$|\.(test|spec)\.',re.I)
    prod=[p for p in paths if p and p != '.pilot-started' and not (os.getenv('HARBOR_DEV')=='1' and (p=='dev' or p.startswith('.bench/'))) and not ignored.search(p)]
    if any((d/p).is_symlink() for p in prod):raise ValueError('Unexpected symlink in proposed edit')
    if not prod:return b''
    return git(d,'diff','--binary','--cached','--no-renames','HEAD','--',*prod)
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
    HARBOR_DEV_TRIAL names the trial's compose project, so that container is charged with its grader (mt#5445)."""
    env=dict(os.environ if base is None else base)
    if env.get('HARBOR_DEV')=='1':
        env['HARBOR_DEV_TASK']=task
        if trial:env['HARBOR_DEV_TRIAL']=trial
    if model:env['HARBOR_MODEL']=model
    if effort:env['HARBOR_EFFORT']=effort
    return env

async def reap(p,wait_s=10):
    """Kill client P if it still runs and wait for it, even while this task is being cancelled."""
    if p.returncode is None:
        p.kill()
        with contextlib.suppress(BaseException):
            await asyncio.wait_for(p.wait(),wait_s)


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
            prompt=instruction.replace('the `/app` directory','the current directory')+"""

Use only the current disposable source checkout. Work independently and edit production sources only. No network, outside files, git history, commits, installations, delegation, or external state changes. The dependency environment and tests are held by the evaluator. Review the source and your edits, then stop. Do not ask for input."""
            if os.getenv("HARBOR_DEV")=="1":
                from agent import profile as profiles, development
                dev_profile=profiles.load(task)
                if result.stdout.strip().splitlines()[0]!=dev_profile.revision:raise RuntimeError("Mismatched development checkout")
                prompt=prompt.replace("The dependency environment and tests are held by the evaluator.", development.prompt(dev_profile))
            base=log/'session' 
            with (log/'local.log').open('w') as diag:
                trial=trial_name(environment)
                child_env=child_environment(task,self.pilot_model,self.pilot_effort,trial=trial)
                # mt#5445: while the client may run a development container, hold this trial's task container at
                # capacity.TASK_CEILING_MB, so the pair fits the memory plan; its limit is restored before grading.
                from agent import capacity
                # Before the limit is restored, the client is reaped (killed if Harbor cancelled this run) and its
                # development container removed and verified gone.
                ceiling=(capacity.task_ceiling(trial,settle=lambda:capacity.clear_development(trial))
                         if os.getenv('HARBOR_DEV')=='1' and trial else contextlib.nullcontext([]))
                with ceiling as held:
                    (log/'task-ceiling.json').write_text(json.dumps(held))
                    p=await asyncio.create_subprocess_exec(sys.executable,str(self.client),level,arm,str(base),cwd=d,stdin=asyncio.subprocess.PIPE,stdout=diag,stderr=diag,env=child_env)
                    try:
                        await p.communicate(prompt.encode())
                    finally:
                        await reap(p)
            metrics=log/'session.metrics'
            row=json.loads(metrics.read_text()) if metrics.exists() else {}
            record_usage(context,row)
            context.metadata={**row,'source_revision':result.stdout.strip()}
            if p.returncode:raise RuntimeError(f"{row.get('outcome','infra_error')}: {row.get('error','see agent/local.log and agent/session.stderr')}")
            self.validate(arm,row)
            patch=await asyncio.to_thread(make_patch,d)
            (log/'model.patch').write_bytes(patch)
            context.metadata={**row,'source_revision':result.stdout.strip(),'patch_bytes':len(patch),'patch_sha256':hashlib.sha256(patch).hexdigest()}
            if patch:
                await environment.upload_file(log/'model.patch','/tmp/submission.patch')
                applied=await environment.exec('cd /app && git apply --check /tmp/submission.patch && git apply /tmp/submission.patch',timeout_sec=60)
                if applied.return_code:raise RuntimeError('Patch replay failed: '+applied.stderr[:320])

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
