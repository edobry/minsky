"""Use the signed-in clients locally. The Docker verifier never receives a credential."""
from pathlib import Path
try:from project import project, database_failure, DATABASE_MB
except ImportError:from agent.project import project, database_failure, DATABASE_MB  # imported as a package by tests
from contextlib import nullcontext, contextmanager
import json, subprocess as sp, os,re,sys,time,shutil,signal,shlex,collections,tomllib
F=Path(__file__).resolve().parent
# mt#5457: the checkout holding this runner, so a pinned checkout stages and runs its own harness.
ROOT=F.parent.parent
MODELS={'luna':'gpt-6-luna','haiku':'haiku','gemini':'gemini-4-neon'}
# agent/preflight.py imports this module and sets LEVEL/MODEL itself, so argv is read only when run.
LEVEL,arm,logpath=sys.argv[1:] if __name__=='__main__' else ('luna',None,None)
DEV=os.getenv("HARBOR_DEV")=="1"
try:import accounting as acct
except ImportError:from agent import accounting as acct
try:import gemini as gem
except ImportError:from agent import gemini as gem
# mt#5428: the matrix planner selects model and effort per agent; the defaults reproduce the pilot.
MODEL=os.getenv('HARBOR_MODEL') or MODELS[LEVEL]
EFFORT=os.getenv('HARBOR_EFFORT') or 'high'
MAX_TURNS={'haiku':50,'luna':None,'gemini':None}  # codex exec and agy expose no turn cap
TIMEOUT=int(os.getenv('HARBOR_CLIENT_TIMEOUT') or 1100)
# mt#5426: Codex's default 32 KiB cut AGENTS.md (178,517 bytes) to its first ~18%. This loads all of it;
# setup() refuses a file that would still be cut rather than truncating silently.
CODEX_DOC_MAX_BYTES=262144
# Filled progressively so a failed or invalid trial still leaves its usage and evidence behind.
RECORD={}
class HarnessInvalid(RuntimeError):
 """The run cannot be compared: auth, overage, fingerprint or activation failed."""
def check(ok,why):
 if not ok:raise RuntimeError(why)
def invalid(ok,why):
 if not ok:raise HarnessInvalid(why)
def version(args):
 try:return sp.run(args,capture_output=True,text=True,timeout=30).stdout.strip() or acct.UNAVAILABLE
 except (OSError,sp.SubprocessError):return acct.UNAVAILABLE
def minsky_revision():
 try:
  head=sp.run(['git','rev-parse','HEAD'],cwd=ROOT,capture_output=True,text=True,timeout=30).stdout.strip()
  dirty=sp.run(['git','status','--porcelain','--untracked-files=no'],cwd=ROOT,capture_output=True,text=True,timeout=60).stdout
  return dict(head=head or acct.UNAVAILABLE,dirty=bool(dirty.strip()),dirty_sha256=acct.digest(dirty) if dirty.strip() else None)
 except (OSError,sp.SubprocessError):return dict(head=acct.UNAVAILABLE,dirty=None,dirty_sha256=None)
TRIAL_EVENTS='<trial-events>'
TRIAL_ROOT='@TRIAL@'
def shell_words(s):
 """(start, end, value) for each POSIX shell word of S: the span as written and the word it denotes.
 Raises ValueError on an unterminated quote or a trailing backslash."""
 out,i,n=[],0,len(s)
 while i<n:
  if s[i].isspace():i+=1;continue
  start,val=i,[]
  while i<n and not s[i].isspace():
   c=s[i]
   if c=="'":
    j=s.find("'",i+1)
    if j<0:raise ValueError('unterminated single quote')
    val.append(s[i+1:j]);i=j+1
   elif c=='"':
    i+=1
    while True:
     if i>=n:raise ValueError('unterminated double quote')
     c=s[i]
     if c=='"':i+=1;break
     if c=='\\' and i+1<n and s[i+1] in '$`"\\\n':val.append(s[i+1]);i+=2;continue
     val.append(c);i+=1
   elif c=='\\':
    if i+1>=n:raise ValueError('trailing backslash')
    val.append(s[i+1]);i+=2
   else:val.append(c);i+=1
  out.append((start,i,''.join(val)))
 return out
def sq(p):
 """P in single quotes whatever its characters, so the rendering of a path depends only on its text."""
 return "'"+str(p).replace("'","'\"'\"'")+"'"
def portable(x,events,trial=None,shell=False):
 """GENERATED as the fingerprint sees it (mt#5457). Two paths differ between trials of one harness: the
 trial root, and the event log Harbor puts under its job directory, outside that root. Each is replaced
 only where, and in the form, the generator writes it, so any other edit still changes the hash.
 A literal value (an argv element, an environment or file path) is compared literally: one equal to the
 log becomes a placeholder, and the root is replaced wherever it occurs. A nested JSON document is
 decoded first, so escaping hides nothing. A hook command (the COMMAND of a {"type": "command"} entry)
 is shell text, and two renderings are replaced there: a whole word written exactly as
 shlex.quote(log), and the root's text inside an sq()-quoted operand. Every other byte of the command,
 the rest of that operand included, is kept as written."""
 if isinstance(x,dict):return {k:portable(v,events,trial,k=='command' and x.get('type')=='command') for k,v in x.items()}
 if isinstance(x,list):return [portable(v,events,trial) for v in x]
 if not isinstance(x,str):return x
 e=str(events) if events is not None else None
 if not shell:
  if x==e:return TRIAL_EVENTS
  if x[:1] in '{[':
   try:return portable(json.loads(x),events,trial)
   except ValueError:pass
  return x.replace(trial,TRIAL_ROOT) if trial else x
 if e:
  # An unparseable command keeps its log, so the trials differ and a frozen run refuses: fail closed.
  try:spans=shell_words(x)
  except ValueError:spans=[]
  q,out,last=shlex.quote(e),[],0
  for a,b,_ in spans:
   if x[a:b]==q:out.append(x[last:a]+TRIAL_EVENTS);last=b
  x=''.join(out)+x[last:]
 return x.replace(sq(trial)[1:-1],TRIAL_ROOT) if trial else x
def dev_protocol():
 """The development prompt protocol the adapter launched this trial under (mt#5470); None outside
 development mode. It is part of the fingerprint, so a frozen run never mixes protocols."""
 return os.getenv('HARBOR_DEV_PROTOCOL') if DEV else None
def freeze(d,generated,client_version,limits,events=None):
 """Fingerprint the harness just before the model starts; refuse a changed one in a frozen run.
 GENERATED is the parsed configuration the client wrote (a string only in older tests); EVENTS is this
 trial's event log. portable() normalises both per-trial paths in it."""
 trial=str(d.parent.parent)
 if not isinstance(generated,str):generated=json.dumps(portable(generated,events,trial),sort_keys=True,ensure_ascii=False)
 parts=dict(provider=LEVEL,arm=arm,model=MODEL,effort=EFFORT,client_version=client_version,limits=limits,
            minsky=minsky_revision(),dev_protocol=dev_protocol(),
            minsky_files=acct.tree_digest(ROOT,MINSKY_FILES[LEVEL]) if arm=='minsky' else None,
            runner=acct.tree_digest(F,[p.name for p in F.glob('*.py')]+['local.sb']),
            generated=acct.digest(generated.replace(trial,TRIAL_ROOT)))
 fp=acct.harness_fingerprint(parts)
 RECORD['harness_fingerprint']=fp
 frozen=os.getenv('HARBOR_FROZEN_DIR')
 if frozen:
  # The first trial of each configuration pins its fingerprint; every later one must match.
  pin=Path(frozen)/f'{LEVEL}-{arm}-{MODEL}-{EFFORT}.sha256'
  try:
   with pin.open('x') as f:f.write(fp['sha256'])
  except FileExistsError:
   want=pin.read_text().strip()
   invalid(want==fp['sha256'],f'Harness fingerprint changed during frozen run: pinned {want[:12]}, now {fp["sha256"][:12]}')
 return fp
# Files read from the Minsky checkout by each provider's Minsky arm, copied or executed in place.
CLAUDE_COMPILE_HOOK='scripts/ensure-compiled.ts'
CLAUDE_COMPILE_INPUTS=(CLAUDE_COMPILE_HOOK,'packages/domain/src/compile/run-checkout-compile.ts')
MINSKY_FILES={'haiku':['.minsky/rules','.minsky/skills','.claude/agents','.claude/skills','.claude/rules',
                       '.claude/settings.json','.claude/hooks','CLAUDE.md','AGENTS.md',*CLAUDE_COMPILE_INPUTS],
              'luna':['.minsky/rules','.minsky/skills','AGENTS.md','.codex/agents','.codex/hooks.json','.codex/hooks','.claude/skills'],
              'gemini':['.minsky/rules','.minsky/skills','AGENTS.md','.codex/hooks.json','.codex/hooks','.claude/skills']}
# mt#5459: every Codex Minsky-arm input is tracked, so a fresh pinned checkout reproduces the arm.
# Skills: Codex scans a repository's .agents/skills, and the arm gets the same compiled-plus-vendored tree
# the Claude arm stages (.claude/skills). The gitignored .agents/skills it used to copy was a stale copy of it.
# Hooks: CODEX_HOOKS is the list `minsky compile --target codex-hooks` generates. Its commands ask git for the
# checkout at run time; a trial runs in another repository, so codex_hooks() puts this checkout's path there.
CODEX_SKILLS='.claude/skills'
CODEX_HOOKS='.codex/hooks.json'
# codexHookCommand() in packages/domain/src/compile/targets/codex-hook-manifest.ts writes this.
CODEX_HOOK_PREFIX='"$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/.codex/hooks/'
def codex_hooks():
 """The Codex arm's hook manifest with each command resolved to this checkout's .codex/hooks.
 Refuses a command that is not exactly the generated form around one script there, or whose script is missing.
 Checked after resolving symlinks too, so neither a linked script nor a linked .codex/hooks can run code from
 elsewhere."""
 cfg=json.loads((ROOT/CODEX_HOOKS).read_text())
 hooks=(ROOT/'.codex/hooks').resolve()
 check(hooks==ROOT.resolve()/'.codex/hooks',f'.codex/hooks is a link, to {hooks}')
 for groups in cfg['hooks'].values():
  for g in groups:
   for h in g['hooks']:
    m=re.fullmatch(re.escape(CODEX_HOOK_PREFIX)+r'([a-z0-9-]+\.ts)"',h['command'])
    path=ROOT/'.codex/hooks'/(m[1] if m else '')
    check(m and path.is_file() and path.resolve().parent==hooks,
          f'{CODEX_HOOKS}: {h["command"]!r} is not a script in .codex/hooks/')
    h['command']=str(path)
 return cfg
def cmd(args,cwd,env=None):
 return sp.run(args,cwd=cwd,env=env,capture_output=True,check=True,text=True,timeout=30).stdout.strip()
def environment(state):
 return dict(USER=Path.home().name,LOGNAME=Path.home().name,HOME=str(Path.home()),PATH=os.environ['PATH'],LANG='en_US.UTF-8',
             MINSKY_STATE_DIR=str(state),CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC='1',
             TMPDIR=os.environ.get('TMPDIR','/tmp'),GIT_TERMINAL_PROMPT='0')
def setup(d,full,env,log):
 home=d.parent.parent/'codex-home'
 home.mkdir(mode=0o700)
 real=Path.home()/'.codex'
 assert json.loads((real/'auth.json').read_text()).get('auth_mode')=='chatgpt'
 (home/'auth.json').symlink_to(real/'auth.json')
 if full:
  size=(d/'AGENTS.md').stat().st_size
  invalid(size<=CODEX_DOC_MAX_BYTES,f'AGENTS.md is {size} bytes; Codex would load only the first {CODEX_DOC_MAX_BYTES}')
 shutil.copyfile(real/'hooks.json',home/'hooks.json')
 env['CODEX_HOME']=str(home)
 config=f'''model = "{MODEL}"
model_reasoning_effort = "{EFFORT}"
forced_login_method = "chatgpt"
web_search = "disabled"
approval_policy = "never"
project_doc_max_bytes = {CODEX_DOC_MAX_BYTES if full else 0}
[projects."{d}"]
trust_level = "trusted"
[features]
apps = false
plugins = false
mcp_lazy_stdio_startup = false
'''
 if full:
  cod=d/'.codex'
  cod.mkdir(exist_ok=True)
  shutil.copytree(ROOT/'.codex/agents',cod/'agents')
  skills=ROOT/CODEX_SKILLS
  links=[p for p in [skills,*skills.rglob('*')] if p.is_symlink()]
  check(not links,f'{CODEX_SKILLS} holds links, which would stage content from outside the checkout: {links[:3]}')
  shutil.copytree(skills,d/'.agents/skills')
  cfg=codex_hooks()
  inst=[sys.executable,str(F/'instrument.py')]
  for event,groups in cfg['hooks'].items():
   for g in groups:
    for h in g['hooks']:
     h['command']=shlex.join(inst+['hook',str(log),event,h['command']])
  (cod/'hooks.json').write_text(json.dumps(cfg))
  mcp=inst[1:]+['mcp',str(log),shutil.which('minsky'),'mcp','start']
  config+=f'''[mcp_servers.minsky]
command = "{sys.executable}"
args = {json.dumps(mcp)}
required = true
startup_timeout_sec = 45
env_vars = ["MINSKY_STATE_DIR", "PATH", "HOME"]
[mcp_servers.minsky.tools.git_diff]
approval_mode = "approve"
'''
 (home/'config.toml').write_text(config)
 p=sp.run(['codex','login','status'],cwd=d,env=env,capture_output=True,text=True)
 assert p.returncode==0 and 'Logged in using ChatGPT' in p.stderr+p.stdout
class Cancelled(BaseException):
 """This client was told to stop (SIGTERM from the adapter when Harbor's deadline fired) before it finished."""
_DEFER={'depth':0,'pending':False}
def _cancel():
 signal.signal(signal.SIGTERM,signal.SIG_IGN)
 raise Cancelled('SIGTERM')
def cancel_on_sigterm():
 """Turn SIGTERM into Cancelled, once, so runproc reaps the session's process group and run_trial writes metrics."""
 def handler(signum,frame):
  if _DEFER['depth']:_DEFER['pending']=True
  else:_cancel()
 signal.signal(signal.SIGTERM,handler)
@contextmanager
def deferred_cancel():
 """Hold a SIGTERM until the block ends. Between Popen starting the session and its process group being recorded,
 a Cancelled would leave a running session that neither runproc nor the adapter knows to kill (mt#5458). Blocking the
 signal with sigmask instead would be inherited by the session itself."""
 _DEFER['depth']+=1
 try:yield
 finally:
  _DEFER['depth']-=1
  if not _DEFER['depth'] and _DEFER['pending']:
   _DEFER['pending']=False
   _cancel()
POLL_S=5
def wait_deadline(p,timeout,clock=time.time,poll=POLL_S):
 """Wait for P up to TIMEOUT seconds of elapsed time, counting time the host spends asleep (mt#5458).

 Popen.wait(timeout) measures time.monotonic, which on macOS stops while the host sleeps, so a sleeping
 laptop could hold a 1100s client budget open for hours while Harbor's own deadline, which counts wall time
 (harbor/trial/deadline.py), expired first. The monotonic bound is kept too; whichever is reached first wins.
 Raises subprocess.TimeoutExpired like Popen.wait."""
 wall_end=clock()+timeout
 mono_end=time.monotonic()+timeout
 while True:
  left=min(wall_end-clock(),mono_end-time.monotonic())
  if left<=0:raise sp.TimeoutExpired(p.args,timeout)
  try:return p.wait(timeout=min(poll,left))
  except sp.TimeoutExpired:pass
def kill_group(pgid):
 try:os.killpg(pgid,signal.SIGKILL)
 except (ProcessLookupError,PermissionError):pass
def runproc(opts,d,env,base,timeout=1100):
 base.with_suffix('.t0').write_text(str(time.time()))
 start=time.monotonic()
 with base.with_suffix('.jsonl').open('x') as out,base.with_suffix('.stderr').open('x') as err:
  p=None
  timed_out=False
  try:
   with deferred_cancel():
    p=sp.Popen(opts,cwd=d,env=env,stdin=sp.DEVNULL,stdout=out,stderr=err,start_new_session=True)
    # The session leads its own process group. Recorded so the adapter can still reap it if this client
    # is killed outright: a SIGKILLed client cannot run the cleanup below (mt#5458).
    base.with_suffix('.pgid').write_text(str(p.pid))
   wait_deadline(p,timeout)
   # The session has exited; background commands it started may not have. The trial is over, so reap them.
   kill_group(p.pid)
  except BaseException as e:
   if p is None:raise
   kill_group(p.pid)
   p.wait()
   # A timeout is a scored outcome, not a lost trial: keep the partial trace and its usage.
   if not isinstance(e,sp.TimeoutExpired):raise
   timed_out=True
 RECORD['timed_out']=timed_out
 seconds=round(time.monotonic()-start,2)
 base.with_suffix('.t1').write_text(str(time.time()))
 ev=[]
 for line in base.with_suffix('.jsonl').read_text().splitlines():
  try:ev.append(json.loads(line))
  except ValueError:pass
 base.with_suffix('.elapsed').write_text(str(seconds))
 RECORD['seconds']=seconds
 if p.returncode and not timed_out and not any(e.get('subtype')=='error_max_turns' for e in ev):
  raise RuntimeError('Process failed '+str(base))
 return seconds,ev
def codex(d,full,env,base,prompt):
 log=base.with_suffix('.events')
 setup(d,full,env,log)
 opts=['codex','exec','--json','--color','never','-s','workspace-write','--dangerously-bypass-hook-trust','-m',MODEL,'--',prompt]
 client_version=version(['codex','--version'])
 limits=codex_limits(full)
 RECORD.update(client_version=client_version,limits=limits)
 freeze(d,dict(config=tomllib.loads((Path(env['CODEX_HOME'])/'config.toml').read_text()),
            hooks=json.loads((d/'.codex/hooks.json').read_text()) if full else None),client_version,limits,log)
 elapsed,ev=runproc(opts,d,env,base,TIMEOUT)
 records=codex_records(env)
 obs=acct.codex_observed(records)
 base.with_suffix('.models').write_text(json.dumps(dict(models=obs['models'],effort=obs['effort'])))
 base.with_suffix('.limits').write_text(json.dumps(obs['meters']))
 sid=next((e['thread_id'] for e in ev if e.get('type')=='thread.started'),None)
 RECORD.update(session=sid,models_observed=obs['models'],effort_observed=obs['effort'],
               model_fallback=acct.model_fallback(MODEL,obs['models']),
               **usage_fields(acct.codex_usage(ev,records),obs['models'][0] if len(obs['models'])==1 else MODEL))
 confirm_codex_subscription_only(obs['meters'])
 events=[json.loads(l) for l in log.read_text().splitlines()] if log.exists() else []
 hooks=[e for e in events if 'event' in e and e['exit']==0]
 tools=max([e.get('tools',0) for e in events]+[0])
 RECORD.update(hooks=len(hooks),mcp_tools=tools)
 invalid((any(e['event']=='SessionStart' for e in hooks) and tools>0) if full else not events,'Harness verification failed '+str(events)[:400])
 RECORD['outcome']=acct.classify_codex(ev,RECORD['timed_out'])
 check(RECORD['outcome']!='infra_error','Codex ended without a completed turn')
 # Kept for pilot/summary.ts compatibility: `model` and `confirmed_models` predate mt#5428.
 return dict(model=MODEL,confirmed_models=[[m,obs['effort']] for m in obs['models']],seconds=elapsed)
def confirm_codex_subscription_only(meters):
 """Mark the trial subscription-only only on explicit evidence; unknown or paid raises HarnessInvalid."""
 invalid(acct.codex_paid_credits(meters) is False,'Cannot confirm subscription-only usage: paid credits available, incomplete, or no rate-limit meter')
 RECORD['subscription_only']=True

def codex_records(env):
 records=[]
 for f in sorted(Path(env['CODEX_HOME']).glob('sessions/**/*.jsonl')):
  records+=acct._parse_lines(f.read_text().splitlines())
 return records
def codex_limits(full):
 return dict(max_turns=MAX_TURNS[LEVEL],client_timeout_s=TIMEOUT,sandbox='workspace-write',approval_policy='never',
             web_search=False,instructions_max_bytes=CODEX_DOC_MAX_BYTES if full else 0,tools=['shell','apply_patch']+(['mcp:minsky:*'] if full else []),
             delegation='available, prohibited by prompt' if full else 'unavailable')
def usage_fields(u,model=None):
 """Flatten a usage record into the metrics columns, with cost and provenance."""
 usage=u['usage']
 out=dict(usage=usage,usage_source=u['source'],turns=u.get('turns'))
 if usage is None:
  return dict(out,input=None,cache_read=None,output=None,tokens=None,usd=None,usd_source=acct.UNAVAILABLE)
 out.update(input=usage['input_tokens'],cache_read=usage['cached_input_tokens'],output=usage['output_tokens'],
            tokens=usage['input_tokens']+usage['output_tokens'])
 if 'usd' in u:
  out.update(usd=u['usd'],usd_source='client-reported' if u['usd'] is not None else acct.UNAVAILABLE)
 else:
  usd,prov=acct.codex_api_equivalent(model or MODEL,usage)
  out.update(usd=usd,usd_source=prov)
 return out

def claude(d,full,env,base,prompt):
 auth=json.loads(cmd(['claude','auth','status'],d,env))
 assert auth['authMethod']=='claude.ai' and auth['subscriptionType']=='max' and auth['apiProvider']=='firstParty'
 assert json.loads((Path.home()/'.claude.json').read_text())['oauthAccount']['hasExtraUsageEnabled'] is False
 opts=claude_options(d,full,base)
 client_version=version(['claude','--version'])
 limits=claude_limits(opts)
 RECORD.update(client_version=client_version,limits=limits)
 freeze(d,dict(argv=opts,settings=json.loads((d/'.claude/settings.json').read_text()) if full else None),
        client_version,limits,base.with_suffix('.events'))
 seconds,ev=runproc(opts+['--',prompt],d,env,base,TIMEOUT)
 base.with_suffix('.limits').write_text(json.dumps([e['rate_limit_info'] for e in ev if e.get('type')=='rate_limit_event']))
 base.with_suffix('.start').write_text(str((d/'.pilot-started').exists()))
 return parse_claude(seconds,ev,full,(d/'.pilot-started').exists())
def claude_hooks(obj):
 """Resolve only a plain generated hook or the tracked SessionStart script, never shell text."""
 # The comparison runner also renders settings-only fixtures. stage() always requires a
 # generated tree for actual trials. Where that tree exists, every named hook must exist.
 generated=(ROOT/'.claude/hooks').exists()
 for event,groups in obj['hooks'].items():
  for group in groups:
   for h in group['hooks']:
    command=h.get('command')
    invalid(h.get('type')=='command' and isinstance(command,str),'Expected a Claude hook command')
    if event=='SessionStart' and command=='$CLAUDE_PROJECT_DIR/'+CLAUDE_COMPILE_HOOK:
     rel=CLAUDE_COMPILE_HOOK
    else:
     match=re.fullmatch(r'\$CLAUDE_PROJECT_DIR/(\.claude/hooks/[a-z0-9-]+\.ts)',command)
     invalid(match,f'Unrecognized Claude hook for {event}')
     rel=match[1]
    path=ROOT/rel
    invalid(path.resolve()==ROOT.resolve()/rel and (not generated or path.is_file()),
            f'Missing or linked Claude hook: {rel}')
    yield event,h,rel

def unlinked(root,rel):
 """Reject a link in any component before reading a source or writing a trial path."""
 path=root
 invalid(not path.is_symlink(),f'Linked staging root for {rel}')
 for part in Path(rel).parts:
  path=path/part
  invalid(not path.is_symlink(),f'Linked staging path: {rel}')
 return path

def checked_tree(rel):
 """copytree follows nested links. Inspect every entry before staging the first file."""
 def inspect(directory):
  for child in directory.iterdir():
   invalid(not child.is_symlink(),f'Linked staging input: {child.relative_to(ROOT)}')
   if child.is_dir():inspect(child)
   else:invalid(child.is_file(),f'Non-file staging input: {child.relative_to(ROOT)}')
 directory=unlinked(ROOT,rel)
 invalid(directory.is_dir(),f'Missing staging directory: {rel}')
 inspect(directory)
 return directory

def require_compiled(*,bootstrap=True):
 """The harness must already be compiled. Never ask the startup hook to repair it during a trial."""
 if bootstrap:
  for rel in (*CLAUDE_COMPILE_INPUTS,'CLAUDE.md','AGENTS.md','.claude/hooks/session-start.ts'):
   invalid(unlinked(ROOT,rel).is_file(),f'Missing Claude input: {rel}')
 for name in ('rules','skills','agents','hooks'):
  directory=checked_tree('.claude/'+name)
  if bootstrap:invalid(any(directory.iterdir()),f'Missing generated Claude {name}')

def claude_options(d,full,base):
 """Rewrite the copied project settings and return the CLI arguments. Shared with agent/preflight.py."""
 servers={}
 if full:
  cfg=d/'.claude/settings.json'
  obj=json.loads(cfg.read_text())
  for event,h,rel in claude_hooks(obj):
   if DEV and rel in ('.claude/hooks/typecheck-on-edit.ts','.claude/hooks/typecheck-on-stop.ts'):
    h['command']=shlex.join([sys.executable,str(F/'instrument.py'),'hook',str(base.with_suffix('.events')),event,str(ROOT/rel)])
    continue
   # Always quoted (mt#5457): these paths are wherever they were created, spaces included, and an
   # sq() rendering depends only on the path, which is what lets freeze() replace the trial root in it.
   h['command']='/usr/bin/env HOME='+sq(d.parent.parent/'minsky-home')+' /usr/bin/sandbox-exec -f '+sq(F/'local.sb')+' '+sq(ROOT/rel)
   if rel==CLAUDE_COMPILE_HOOK:
    require_compiled()
    # No hook-input cwd: check only the pinned harness, never compile the disposable task checkout.
    h['command']+=' </dev/null'
   if event=='SessionStart' and rel=='.claude/hooks/session-start.ts':
    h['command']+=' && touch "$CLAUDE_PROJECT_DIR/.pilot-started"'
  cfg.write_text(json.dumps(obj))

  servers={'minsky':{'command':'/usr/bin/env','args':['HOME='+str(d.parent.parent/'minsky-home'),'/usr/bin/sandbox-exec','-f',str(F/'local.sb'),shutil.which('minsky'),'mcp','start']}}
 opts=['claude','-p','--model',MODEL,'--effort',EFFORT,'--setting-sources','project','--verbose','--include-hook-events','--output-format','stream-json','--no-session-persistence','--max-turns','50','--permission-mode','dontAsk','--strict-mcp-config','--mcp-config',json.dumps({'mcpServers':servers}),'--allowedTools','Read','Glob','Grep','Edit','Write']
 if DEV:opts+=['Bash(./dev:*)']
 opts+=['mcp__minsky__rules_list','mcp__minsky__rules_get'] if full else ['--safe-mode']
 return opts
def claude_limits(opts):
 i=opts.index('--allowedTools')
 tools=[o for o in opts[i+1:] if not o.startswith('--')]
 return dict(max_turns=int(opts[opts.index('--max-turns')+1]),client_timeout_s=TIMEOUT,permission_mode=opts[opts.index('--permission-mode')+1],
             web_search=False,tools=tools,delegation='available' if {'Task','Agent'}&set(tools) else 'unavailable')
def parse_claude(seconds,ev,full,started):
 """Record usage first, so it survives every check below; then validate the harness."""
 obs=acct.claude_observed(ev)
 use=acct.claude_usage(ev)
 models=sorted(set(obs['message_models'])|set(use['model_usage']))
 results=[e for e in ev if e.get('type')=='result']
 # A background task finishing after a result re-wakes the session, so one process can emit several results;
 # the LAST one ends the session. num_turns and permission_denials are per segment, so they are summed (mt#5458).
 r=results[-1] if results else None
 # usage_fields() carries its own turn count; the result events' num_turns are the authoritative one when
 # present. Passing both as keywords raised TypeError on every Claude trial (found by mt#5426's live smoke).
 fields=usage_fields(use)
 if results:fields['turns']=sum(x.get('num_turns') or 0 for x in results)
 RECORD.update(session=next((e.get('session_id') for e in ev if e.get('subtype')=='init'),None),
               models_observed=models,init_model=obs['init_model'],effort_observed=obs['effort'],
               model_fallback=acct.model_fallback(MODEL,models),**fields,claude_results=len(results),
               denials=sum(len(x.get('permission_denials') or []) for x in results) if results else None)
 if obs['client_version']:RECORD['client_version_init']=obs['client_version']
 init=next((e for e in ev if e.get('subtype')=='init'),None)
 check(init is not None,'Claude emitted no init event')
 invalid(init['apiKeySource']=='none','Claude used an API key: '+str(init['apiKeySource']))
 rate=[e['rate_limit_info'] for e in ev if e.get('type')=='rate_limit_event']
 invalid(acct.claude_overage_ok(rate),'Cannot confirm subscription-only usage: overage available, used, or unreported')
 RECORD['subscription_only']=True
 hooks=collections.Counter(e['hook_event'] for e in ev if e.get('subtype')=='hook_response' and e['outcome']=='success' and e['exit_code']==0)
 n=sum(t.startswith('mcp__minsky__') for t in init['tools'])
 RECORD.update(hooks=sum(hooks.values()),events=hooks,mcp_tools=n)
 if full:
  invalid(started and n>0 and hooks['SessionStart'],'Minsky arm inactive')
  invalid(any(m['name']=='minsky' and m['status']=='connected' for m in init['mcp_servers']),'Minsky MCP not connected')
 else:invalid(not hooks and not n and not init['mcp_servers'],'Contaminated stock arm')
 RECORD['outcome']=acct.classify_claude(ev,RECORD.get('timed_out'))
 check(RECORD['outcome']!='infra_error',str((r or {}).get('result','Claude ended without a result'))[:170])
 return dict(model=init['model'],seconds=seconds,status=r['subtype'] if r else 'timeout')

def gemini_files(d,full,env,log):
 """Write what an arm of a Gemini trial gets in its home folder and checkout, and return it. agent/harness_preflight.py
 checks both arms through this same call."""
 return dict(home=gem.make_home(gem.home_of(d),full,d),
             minsky=gem.stage_minsky(d,ROOT,log,codex_hooks(),env['MINSKY_STATE_DIR'],shutil.which('minsky')) if full else None)
def gemini(d,full,env,base,prompt):
 """One session of Google's `agy` with the user's plan (mt#7119). What it needs and leaves behind: agent/gemini.py."""
 log=base.with_suffix('.events')
 home=gem.home_of(d)
 opts=gem.options(MODEL,EFFORT)
 written=gemini_files(d,full,env,log)
 env=dict(env,HOME=str(home))
 invalid(gem.signed_in(env),'agy is not signed in with a Google account')
 client_version=version(['agy','--version'])
 limits=gem.limits(full,TIMEOUT)
 RECORD.update(client_version=client_version,limits=limits,plan_before=gem.allowance(env))
 freeze(d,dict(written,argv=opts),client_version,limits,log)
 try:
  try:seconds,ev=runproc(opts+['-p',prompt],d,env,base,TIMEOUT)
  finally:
   for g in gem.running_hooks(base):kill_group(g)  # hooks outlive the session's group
   policy=record_gemini(home,base)  # on every path: the trial's folder is deleted, and a failed session spent tokens too
 except Exception:  # not a cancellation: the adapter allows too short a time then to ask Google for the plan's meter
  RECORD['plan_after']=gem.allowance(env)
  raise
 RECORD['plan_after']=gem.allowance(env)
 return validate_gemini(seconds,ev,full,gem.log_rows(log),policy,gem.altered(home,d,written),gem.slipped_through(ev,home,d,arm))
def record_gemini(home,base):
 """What the session answered, used and would cost, from what it left behind, however it ended. Returns the policy's log."""
 trace=base.with_suffix('.jsonl')
 ev=acct._parse_lines(trace.read_text(errors='replace').splitlines()) if trace.exists() else []
 rows,policy=gem.responses(home),gem.log_rows(home/gem.POLICY_LOG)
 base.with_suffix('.responses').write_text(''.join(json.dumps(r)+'\n' for r in rows))
 base.with_suffix('.policy').write_text(''.join(json.dumps(p)+'\n' for p in policy))
 obs,use=gem.observed(rows),gem.usage(ev,rows)
 fields=usage_fields(use)
 fields.update(zip(('usd','usd_source'),gem.list_price(MODEL,use['usage'])))
 RECORD.update(session=gem.conversation(ev),models_observed=obs['models'],effort_observed=obs['effort'],
               model_fallback=acct.model_fallback(gem.model_id(MODEL,EFFORT),obs['models']),**fields,usage_agrees=gem.usage_agrees(ev,rows),
               denials=sum(bool(p.get('refused')) for p in policy),refused_tools=sorted({p['tool'] for p in policy if p.get('refused') and p.get('tool')}))
 return policy
def validate_gemini(seconds,ev,full,events,policy,altered,slipped):
 """Refuse a session that cannot be compared. Its usage is recorded already."""
 want,models=gem.model_id(MODEL,EFFORT),RECORD['models_observed']
 hooks=[e for e in events if 'event' in e and e['exit']==0]
 tools=max([e.get('tools',0) for e in events]+[0])
 # Calls the trace shows beyond those the policy judged: agy lets a call through when the hook is killed or too slow.
 judged=sum(p.get('event')=='PreToolUse' for p in policy)
 RECORD.update(hooks=len(hooks),mcp_tools=tools,unjudged_calls=max(0,gem.tool_calls(ev)-judged))
 invalid(altered is None,f'The setup changed during the session, plan-only usage included: {altered}')
 RECORD['subscription_only']=True
 # No row is no evidence: the stream only repeats what was asked for, so a moved log must not pass as a match.
 invalid(models==[want],f'{want} was asked for; the log of answered requests names {models or "none"}')
 failed=[e for e in [*events,*policy] if 'bridge_failure' in e or 'policy_failure' in e]
 invalid(not failed,'Harness hook failed: '+str(failed)[:300])
 invalid(policy or not gem.tool_calls(ev),'The tool policy did not run')
 invalid(not slipped,f'Calls the policy refuses went through: {slipped}')
 invalid((any(e['event']=='SessionStart' for e in hooks) and tools>0) if full else not events,'Harness verification failed '+str(events)[:400])
 ended=gem.ended_on_refusal(ev)
 invalid(ended is None or RECORD.get('timed_out'),f'agy ended the session on an action it had to ask about: {ended}')
 RECORD['outcome']=gem.classify(ev,RECORD.get('timed_out'))
 result=gem.final_result(ev) or {}
 check(RECORD['outcome']!='infra_error',str(result.get('error') or result.get('status') or 'agy ended without a result')[:170])
 return dict(model=want,seconds=seconds)

def metrics(row,error=None):
 """The trial record. Written on every exit path, including invalid and failed trials."""
 out={**RECORD,**row}
 out.pop('timed_out',None)
 if error is not None:
  out['outcome']=('harness_invalid' if isinstance(error,(HarnessInvalid,AssertionError)) else
                  'cancelled' if isinstance(error,Cancelled) else 'infra_error')
  # A lost database can make the session fail any later check, so it decides the outcome; the error text stays.
  if out.get('database_failure') and out['outcome']!='cancelled':out['outcome']='infra_error'
  out['error']=f'{type(error).__name__}: {error}'[:400]
 provider,auth={'haiku':('claude','claude.ai'),'luna':('codex','chatgpt'),'gemini':('gemini','google')}[LEVEL]
 out.update(arm=arm,provider=provider,model_requested=MODEL,effort_requested=EFFORT,auth=auth,dev_protocol=dev_protocol(),
            # Zero actual spend is claimed only when this trial's own meters confirmed subscription-only use.
            actual_spend_usd=0 if out.get('subscription_only') else None)
 out.setdefault('effort_observed',acct.UNVERIFIED)
 return out
def usage_from_trace(base):
 """Best-effort usage for a trial that failed before its parser ran."""
 path=base.with_suffix('.jsonl')
 if not path.exists():return {}
 ev=acct._parse_lines(path.read_text().splitlines())
 if LEVEL=='haiku':return usage_fields(acct.claude_usage(ev))
 if LEVEL=='gemini':return {}  # record_gemini() has read it, or could not
 return usage_fields(acct.codex_usage(ev,codex_records(dict(CODEX_HOME=str(Path.cwd().parent.parent/'codex-home')))))

def stage(d,level):
 """Copy the Minsky arm's project files into the task checkout. Shared with agent/harness_preflight.py."""
 files=['.minsky/rules','.minsky/skills']
 if level=='haiku':
  # Paired trials can pin a checkout from before the startup script existed. Validate every
  # configured command here too: the paired runner stages without calling claude_options().
  settings=json.loads(unlinked(ROOT,'.claude/settings.json').read_text())
  hooks={rel for _,_,rel in claude_hooks(settings)}
  require_compiled(bootstrap=CLAUDE_COMPILE_HOOK in hooks)
  files+=['.claude/agents','.claude/skills','.claude/rules','.claude/settings.json','CLAUDE.md']
 elif level=='luna':files+=['AGENTS.md']  # agy would load it too, cut at its own limit; gemini.stage_minsky() splits it
 for key in ('.minsky/rules','.minsky/skills'):checked_tree(key)
 for key in files:
  if key in ('CLAUDE.md','AGENTS.md','.claude/settings.json'):
   invalid(unlinked(ROOT,key).is_file(),f'Missing staging file: {key}')
  unlinked(d,key)
 for key in files:
  target=d/key
  target.parent.mkdir(parents=True,exist_ok=True)
  if (ROOT/key).is_dir():shutil.copytree(ROOT/key,target)
  else:shutil.copyfile(ROOT/key,target)

def development_bridge(stack,d,base,task,trial=None):
 """Start TASK's development container and bridge for this checkout; both close with STACK."""
 from agent.development import instance,Bridge
 from agent.profile import load
 dev_profile=load(task)
 cid=stack.enter_context(instance(dev_profile,trial=trial))
 bridge=Bridge(cid,d,base.with_suffix('.docker'),dev_profile)
 stack.enter_context(bridge.active())  # runs the baseline check
 return bridge
def run_trial(d,base,prompt,env,full,dev_task=None,trial=None,develop=development_bridge,session=None,start_database=project):
 """One trial. Every failure, including a refused container admission or a killed baseline before the
 model starts (mt#5445), is caught here so the metrics record is written on every exit path."""
 from contextlib import ExitStack
 session=session or {'haiku':claude,'luna':codex,'gemini':gemini}[LEVEL]
 with ExitStack() as stack:
  row,error,bridge,database={},None,None,None
  try:
   if dev_task:bridge=develop(stack,d,base,dev_task,trial)
   if full:
    serving={}
    if trial:  # only a development trial has a name; the database is admitted and charged beside its container
     from agent.capacity import companion
     serving=dict(companion(DATABASE_MB,trial),until=getattr(bridge,'expires',None))
    database=stack.enter_context(start_database(d,LEVEL,env,**serving))
   row=session(d,full,env,base,prompt)
   if bridge is not None:
    final_rc,_=bridge.invoke(['typecheck'],'postflight')
    row['docker_typecheck_exit']=final_rc
    # mt#5445: a killed checker is an infrastructure failure, so the trial cannot be scored as if it had reported.
    row['docker_infra_failures']=len(bridge.infra)
    if bridge.infra:raise RuntimeError('Development container failure: '+bridge.infra[0])
  except BaseException as e:
   error=e
   # A trial that failed before its parser ran still spent tokens; recover them from the trace.
   if 'usage_source' not in RECORD:
    try:RECORD.update(usage_from_trace(base))
    except Exception as u:RECORD['usage_error']=f'{type(u).__name__}: {u}'[:200]
  # mt#7036: read after a failed session too, since a dead database can be why it failed. Not after a
  # cancellation, where the adapter allows only a short time for this record.
  if database is not None and not isinstance(error,Cancelled):
   try:
    row={**row,'database_memory':database.memory()}
    why=database_failure(row['database_memory'])
    if why:row['database_failure']=why
    if why and error is None:error=RuntimeError(why)
   except Cancelled as e:
    # Told to stop while asking Docker: the record below is still written, with the session's own failure beside it.
    if error is not None:row={**row,'session_error':f'{type(error).__name__}: {error}'[:400]}
    error=e
  base.with_suffix('.metrics').write_text(json.dumps(metrics(row,error),default=str))
  if error is not None:raise error

if __name__=='__main__':
 cancel_on_sigterm()
 d=Path.cwd()
 base=Path(logpath)
 env=environment(d.parent.parent)
 full=arm=='minsky'
 if full:stage(d,LEVEL)
 prompt=sys.stdin.read()
 run_trial(d,base,prompt,env,full,os.environ.get('HARBOR_DEV_TASK') if DEV else None,os.environ.get('HARBOR_DEV_TRIAL'))
