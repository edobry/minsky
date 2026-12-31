"""Check what each agent harness actually does before a benchmark run spends quota (mt#5426).

    uv run --locked python -m agent.harness_preflight [--live]   # write pilot/harness/report.json
    uv run --locked python -m agent.harness_preflight gate       # exit 1 unless the report allows a run
    uv run --locked python -m agent.harness_preflight [gate] --provider gemini   # the same for Gemini: report-gemini.json

This checks the HARNESS (instructions, skills, hooks, MCP, guards, stock isolation). Each provider's
Minsky arm is built with the same functions agent/client.py uses for a real trial (stage, setup,
claude_options, project), and every hook and MCP check runs the COMMAND THAT CONFIGURATION CONTAINS,
in the trial directory, with the trial's environment. agent/task_preflight.py (mt#5427) checks each
benchmark task; the two are independent.

Every check ends verified, failed, skipped or unsupported, with evidence. Only verified satisfies a
required check. A zero exit is never evidence on its own: an edit check needs the diagnostic AND a
compiler call recorded by a wrapper, so a hook that exits 0 without compiling fails. The raw evidence
(hook invocations, compiler calls, session streams, Docker arguments) is kept under
pilot/harness/evidence/<time>/, scanned for credential shapes, and referenced from the report.

--live adds a short subscription-only smoke: one session per provider and arm, four in all. It needs
the same logins and Docker as ./live and makes no API-key calls.

    uv run --locked python -m agent.harness_preflight dev TASK        # write pilot/harness/dev-TASK.json
    uv run --locked python -m agent.harness_preflight dev-gate TASK   # exit 1 unless ./dev-pilot may run TASK
    uv run --locked python -m agent.harness_preflight dev TASK --provider gemini   # write dev-TASK.gemini.json; dev-gate takes it too

`dev` covers the development pilot's container mode (HARBOR_DEV, mt#5435). Per provider it builds the
Minsky arm with client.DEV on, starts the task's container and bridge (agent/development.py) exactly as
a dev trial does, and runs the edit, stop and recovery cycle through the hook commands that
configuration contains. The compile happens in the container, so the compiler-call evidence is the
bridge's own log: a hook whose typecheck request never reaches the bridge fails, whatever it prints.
Every `docker run` goes through a recording shim and is checked for credential exposure. It makes no
model calls. ./dev-pilot refuses a hook_typecheck task without a verified, fresh dev report for it.

The Minsky checkout checked is client.ROOT, the one the runner stages from. The report records it and
the gate refuses a report made against a different checkout or older inputs.
"""
import argparse, datetime, hashlib, io, json, os, re, shlex, shutil, signal, subprocess as sp, sys, tarfile, tempfile, threading, tomllib, uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
EVALS = HERE.parent
OUT = EVALS/'pilot/harness'
sys.path.insert(0, str(HERE))
import client  # noqa: E402  (client reads argv only when run directly)
import gemini  # noqa: E402
from agent.development import hook_compiler  # noqa: E402

ROOT = client.ROOT
PROVIDERS = {'claude': 'haiku', 'codex': 'luna'}
# Checked on their own, with --provider: their reports are separate files, and neither ./dev-pilot nor a run with one of
# the two providers above asks for them (mt#7122).
EXTRA = {'gemini': 'gemini'}
LEVELS = {**PROVIDERS, **EXTRA}
EDIT_TOOL = {'claude': 'Edit', 'codex': 'apply_patch', 'gemini': 'edit_file'}
OFFLINE = ['instructions', 'skills', 'hooks_fresh', 'mcp_call', 'edit_feedback', 'stop_block', 'recovery',
           'workspace_guard', 'stock_isolation']
LIVE = ['live_instructions', 'live_activation', 'live_edit_feedback', 'live_stock_isolation', 'docker_credentials']
# No live smoke for these: their trials name the model that answered and refuse an inactive arm (client.validate_gemini).
EXTRA_OFFLINE = [*OFFLINE, 'tool_policy']
DEV = ['dev_edit_feedback', 'dev_stop_block', 'dev_recovery', 'dev_docker_credentials']
DEV_HOOKS = ('typecheck-on-edit.ts', 'typecheck-on-stop.ts')
MAX_AGE_S = 24*3600
CREDENTIAL_NAME = re.compile(r'KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL|ANTHROPIC|OPENAI|CLAUDE|CODEX|GEMINI|GOOGLE|ANTIGRAVITY|AGY', re.I)
CREDENTIAL_PATH = re.compile(r'/\.(codex|claude|gemini|config/(minsky|gcloud)|aws|ssh)(/|$)|/gemini-home(/|$)|/Library/Keychains(/|$)'
                             r'|\.claude\.json|\.netrc|\.npmrc')
ALLOWED_DOCKER_ENV = {'CI', 'POSTGRES_PASSWORD'}  # project.py's disposable per-trial database password
BAD = 'export const count: number = "bad";\n'
GOOD = 'export const count: number = 1;\n'
# Inputs the checks assert something about. A change to any of them invalidates the report.
INPUTS = ['AGENTS.md', 'CLAUDE.md', '.minsky/hooks', '.minsky/rules', '.minsky/skills', '.claude/hooks',
          '.claude/settings.json', '.claude/skills', '.claude/rules', '.claude/agents', '.codex/hooks',
          client.CODEX_HOOKS, '.codex/agents', *client.CLAUDE_COMPILE_INPUTS]
# mt#5459: every input above is tracked. The Codex arm's skills come from client.CODEX_SKILLS (.claude/skills,
# listed above) and its hook manifest from client.CODEX_HOOKS, so none is read from an uncommitted path.


def result(status, detail, **evidence):
    assert status in ('verified', 'failed', 'skipped', 'unsupported')
    return dict(status=status, detail=detail, evidence=evidence)


# ---------- instructions and skills ----------

def instructions_check(text: bytes, cap: int | None):
    """cap=None means the client documents no limit and loads the file whole."""
    lines = text.decode(errors='replace').rstrip('\n').splitlines()
    sentinel = lines[-1] if lines else ''
    if cap is None:
        return result('verified', f'{len(text)} bytes, no client limit', bytes=len(text), sentinel=sentinel)
    if cap == 0:
        return result('failed', 'project instructions disabled (limit 0)', bytes=len(text), limit=0)
    if len(text) <= cap:
        return result('verified', f'{len(text)} of {cap} allowed bytes loaded', bytes=len(text), limit=cap, sentinel=sentinel)
    cut = [l for l in text[:cap].decode(errors='replace').splitlines() if l.startswith('#')]
    return result('failed', f'truncated: {cap} of {len(text)} bytes ({100*cap//len(text)}%) loaded; last heading kept: '
                  f'{cut[-1] if cut else "none"}', bytes=len(text), limit=cap, sentinel=sentinel)


def skills_check(root: Path):
    found = sorted(root.glob('*/SKILL.md')) if root.is_dir() else []
    unnamed = [p.parent.name for p in found if not re.search(r'^name:\s*\S', p.read_text(errors='replace'), re.M)]
    if not found:
        return result('failed', f'no SKILL.md under {root}')
    if unnamed:
        return result('failed', f'{len(unnamed)} skill(s) without a name field', unnamed=unnamed[:10])
    return result('verified', f'{len(found)} skills staged', count=len(found), root=str(root))


# ---------- hook freshness ----------

def strip_header(text: str):
    """Compiled hooks are the source plus a generated header; compile also adds a bun shebang to a
    source that lacks one. Normalize both sides by dropping the header and a leading shebang."""
    out, lines, i = [], text.splitlines(keepends=True), 0
    if lines and lines[0].startswith('#!'):
        i = 1
    while i < len(lines):
        if lines[i].startswith('// Generated by minsky compile') or lines[i].startswith('// Source: .minsky/hooks/'):
            if lines[i].startswith('// Source:') and i+1 < len(lines) and not lines[i+1].strip():
                i += 1
            i += 1
            continue
        out.append(lines[i]); i += 1
    return ''.join(out)


def hook_paths(config: dict):
    """Every .ts hook a configuration runs, whatever wrapper the client put around it."""
    paths = []
    for groups in config.get('hooks', {}).values():
        for g in groups:
            for h in g.get('hooks', []):
                for part in shlex.split(h['command'].replace('$CLAUDE_PROJECT_DIR', str(ROOT))):
                    if part.endswith('.ts'):
                        paths.append(Path(part))
    return paths


def freshness_check(hook_dir: Path, source_dir: Path, referenced: list[Path]):
    stale, missing, checked = [], [], 0
    # The tracked startup script is validated by the client and hashed in INPUTS. It has no
    # generated counterpart. A different path with the same filename must still be checked.
    generated = {p.name for p in referenced if p != ROOT/client.CLAUDE_COMPILE_HOOK}
    names = generated | {p.name for p in hook_dir.glob('*.ts')}
    for name in sorted(names):
        compiled, src = hook_dir/name, source_dir/name
        if not compiled.exists():
            missing.append(name); continue
        if not src.exists():
            continue
        checked += 1
        if strip_header(compiled.read_text(errors='replace')) != strip_header(src.read_text(errors='replace')):
            stale.append(name)
    missing += sorted(n for n in {p.name for p in source_dir.glob('*.ts')} - names if not n.endswith('.test.ts'))
    if stale or missing:
        return result('failed', f'{len(stale)} stale, {len(missing)} missing of {checked} compiled hooks',
                      stale=stale[:25], missing=missing[:25], dir=str(hook_dir))
    return result('verified', f'{checked} hooks match {source_dir}', checked=checked)


# ---------- effective configuration ----------

def configured(config: dict, event: str, hook_name: str):
    """(matcher, command) of the configured hook whose command runs hook_name, else (None, None)."""
    for g in config.get('hooks', {}).get(event, []):
        for h in g.get('hooks', []):
            if hook_name in h['command']:
                return g.get('matcher'), h['command']
    return None, None


def names(matcher, tool):
    return matcher == '.*' or bool(matcher) and bool(re.search(rf'(^|\|){re.escape(tool)}($|\|)', matcher))


def build_minsky_arm(provider, work: Path, d: Path | None = None, dev=False):
    """Build the provider's Minsky arm exactly as client.py does and return what it configured.
    dev=True builds it as a HARBOR_DEV trial does (client.DEV), in an existing task checkout d."""
    level = LEVELS[provider]
    if d is None:
        d = work/f'{provider}-minsky/sessions/task'
        d.mkdir(parents=True)
    client.LEVEL, client.MODEL = level, client.MODELS[level]
    prior, client.DEV = client.DEV, dev
    try:
        return configure_arm(provider, d, level)
    finally:
        client.DEV = prior


def configure_arm(provider, d: Path, level):
    client.stage(d, level)
    env = client.environment(d.parent.parent)
    base = d.parent.parent/'trial'
    if provider == 'gemini':
        return gemini_arm(d, level, env, base)
    if provider == 'claude':
        opts = client.claude_options(d, True, base)
        hooks = json.loads((d/'.claude/settings.json').read_text())
        server = json.loads(opts[opts.index('--mcp-config')+1])['mcpServers'].get('minsky')
        mcp = ([server['command']]+server['args'], env) if server else None
        hook_env = dict(env, CLAUDE_PROJECT_DIR=str(d))  # Claude Code sets this for every hook
    else:
        client.setup(d, True, env, base.with_suffix('.events'))
        hooks = json.loads((d/'.codex/hooks.json').read_text())
        s = tomllib.loads((Path(env['CODEX_HOME'])/'config.toml').read_text()).get('mcp_servers', {}).get('minsky')
        mcp = ([s['command']]+s['args'], {k: env[k] for k in s.get('env_vars', []) if k in env}) if s else None
        hook_env = dict(env)  # Codex sets no project-dir variable; hooks resolve the project from cwd
    return dict(d=d, env=env, hook_env=hook_env, hooks=hooks, mcp=mcp, level=level)


def gemini_arm(d: Path, level, env, base: Path):
    """The Gemini arm as client.gemini() builds it. `agy` runs one program for every event; the hook list it goes through
    lies beside it, so the commands below are that program's."""
    home = gemini.home_of(d)
    written = client.gemini_files(d, True, env, base.with_suffix('.events'))['minsky']
    registered = json.loads((d/'.agents/hooks.json').read_text())['minsky']
    server = json.loads((d/'.agents/mcp_config.json').read_text())['mcpServers']['minsky']
    hook_env = dict(env, HOME=str(home))
    return dict(d=d, env=env, hook_env=hook_env, level=level, manifest=written['manifest'], events=base.with_suffix('.events'), json_only=True,
                hooks=dict(hooks={k: [g if 'hooks' in g else dict(hooks=[g]) for g in v] for k, v in registered.items()}),
                mcp=([server['command'], *server['args']], dict(hook_env, **server['env'])))


def typecheck_commands(provider, hooks: dict):
    """(matcher, edit command, stop command) of the arm's two type-check hooks, None for one that is not configured."""
    edit, stop = ('gemini_hooks.py',)*2 if provider == 'gemini' else DEV_HOOKS
    return *configured(hooks, 'PostToolUse', edit), configured(hooks, 'Stop', stop)[1]


def gemini_instructions(d: Path):
    """AGENTS.md, all of it but Codex's own section, reaches the arm in files `agy` neither cuts nor drops."""
    parts = [p.read_text() for p in sorted((d/'.agents/rules').glob('minsky-*.md'))]
    text = re.sub(r'(?ms)^## On Codex\n.*?(?=^## |\Z)', '', (ROOT/'AGENTS.md').read_text())
    got = ''.join(re.sub(r'(?s)\A---\n.*?\n---\n', '', p) for p in parts)
    sizes = [len(p.encode()) for p in parts]
    if not parts or got != text or max(sizes) >= gemini.RULES_FILE_BYTES or not all(p.startswith('---\ntrigger: always_on\n') for p in parts):
        return result('failed', f'{len(got)} of {len(text)} characters of AGENTS.md in files of {sizes} bytes', bytes=sizes)
    return result('verified', f'AGENTS.md whole but for the part about Codex, in {len(parts)} files of {sizes} bytes, limit {gemini.RULES_FILE_BYTES}', bytes=sizes)


def policy_check(homes: dict, log: Path):
    """The hook in each arm's home folder refuses what leaves the checkout and lets work inside it through."""
    wrong = []
    for arm, (d, env) in homes.items():
        cmd = json.loads((gemini.home_of(d)/gemini.POLICY).read_text())['policy']['PreToolUse'][0]['hooks'][0]['command']
        for refused, tool, args in ((True, 'search_web', dict(query='x')), (True, 'read_file', dict(Path='/etc/hosts')),
                                    (True, 'run_command', dict(CommandLine='ls', BypassSandbox=True)), (True, 'invoke_subagent', dict(Prompt='x')),
                                    (False, 'run_command', dict(CommandLine='ls')), (False, 'edit_file', dict(Path=str(d/'src/x.ts'))),
                                    (arm == 'stock', 'call_mcp_tool', dict(ServerName='minsky', ToolName='rules_list'))):
            rc, out, err = run_hook(cmd, gemini_event('PreToolUse', d, 'policy', tool, args), d, env, log, f'policy-{arm}')
            said = agy_answer(rc, out)
            if said is None or (said.get('decision') == 'deny') != refused:
                wrong.append(f'{arm}: {tool} {"let through" if refused else "refused"} (exit {rc})')
    return result('failed', '; '.join(wrong)[:300]) if wrong else result('verified', f'refuses and lets through as intended in {len(homes)} arms')


def stock_gemini(work: Path):
    d = work/'gemini-stock/sessions/task'
    d.mkdir(parents=True)
    home = gemini.home_of(d)
    client.gemini_files(d, False, client.environment(d.parent.parent), d.parent.parent/'trial.events')
    files = {str(p.relative_to(home)) for p in home.rglob('*') if not p.is_dir() or p.is_symlink()}
    leaks = [f'{f} in the home folder' for f in sorted(files - {gemini.SETTINGS, gemini.POLICY, '.gemini/antigravity-unified-session', 'Library/Keychains'})]
    if list(json.loads((home/gemini.POLICY).read_text())) != ['policy']: leaks.append('a hook besides the tool policy')
    if 'minsky' in (home/gemini.SETTINGS).read_text(): leaks.append('Minsky tools allowed')
    leaks += [f'{p.name} in checkout' for p in d.iterdir()]
    return (result('failed', '; '.join(leaks)) if leaks else
            result('verified', 'own home folder with sign-in, settings and tool policy only; nothing in the checkout'))


# ---------- MCP ----------

def mcp_check(command: list[str], cwd: Path, tool='rules_list', timeout=90, env=None, json_only=False):
    """JSON_ONLY: a line that is not JSON fails the server, as in `agy`, which then drops it. Claude Code and Codex skip one."""
    # Own process group: the configured command is a launcher (env, sandbox-exec, instrument.py) whose
    # server child would otherwise outlive a kill and hold the pipes open.
    p = sp.Popen(command, cwd=cwd, stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE, text=True, env=env,
                 start_new_session=True)
    replies, done, errs, plain = {}, threading.Event(), [], []
    threading.Thread(target=lambda: errs.extend(p.stderr), daemon=True).start()

    def reader():
        for line in p.stdout:
            try:
                m = json.loads(line)
            except ValueError:
                plain.append(line)
                continue
            if 'id' in m:
                replies[m['id']] = m
            if 3 in replies:
                done.set()
    threading.Thread(target=reader, daemon=True).start()

    def send(obj):
        p.stdin.write(json.dumps(obj)+'\n'); p.stdin.flush()
    try:
        send(dict(jsonrpc='2.0', id=1, method='initialize', params=dict(
            protocolVersion='2025-06-18', capabilities={}, clientInfo=dict(name='harness-preflight', version='1'))))
        send(dict(jsonrpc='2.0', method='notifications/initialized'))
        send(dict(jsonrpc='2.0', id=2, method='tools/list'))
        send(dict(jsonrpc='2.0', id=3, method='tools/call', params=dict(name=tool, arguments={})))
        done.wait(timeout)
    finally:
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):  # macOS: EPERM once the group's leader has exited
            p.kill()
        p.wait()
        stderr = ''.join(errs)
        for f in (p.stdin, p.stdout, p.stderr):
            try:
                f.close()
            except OSError:
                pass
    tools = [t['name'] for t in replies.get(2, {}).get('result', {}).get('tools', [])]
    call = replies.get(3)
    if json_only and plain:
        return result('failed', f'the server printed {len(plain)} line(s) that are not JSON, so the client drops it', line=plain[0][:200])
    if not tools:
        return result('failed', 'no tools listed', stderr=stderr[-300:])
    if tool not in tools:
        return result('failed', f'{tool} not among {len(tools)} tools', tools=len(tools))
    if not call or 'error' in call or call.get('result', {}).get('isError') or not call.get('result', {}).get('content'):
        return result('failed', f'{tool} call failed or returned nothing', reply=json.dumps(call)[:400])
    return result('verified', f'{len(tools)} tools; {tool} returned content', tools=len(tools))


def mcp_effective(arm):
    """Launch the server command the provider's configuration names, from the trial directory."""
    if not arm['mcp']:
        return result('failed', 'Minsky arm configuration names no minsky MCP server')
    command, env = arm['mcp']
    return mcp_check(command, arm['d'], env=env, json_only=arm.get('json_only', False))


# ---------- edit, stop, recovery ----------

def fixture(d: Path, tsgo: Path):
    """A minimal TypeScript project whose compiler is a wrapper that records every invocation."""
    (d/'src').mkdir(parents=True, exist_ok=True)
    (d/'tsconfig.json').write_text(json.dumps(dict(compilerOptions=dict(strict=True, noEmit=True), include=['src'])))
    (d/'src/probe.ts').write_text(GOOD)
    calls = d/'.compiler-calls'
    w = d/hook_compiler()
    w.parent.mkdir(parents=True, exist_ok=True)
    w.write_text(f'#!/bin/sh\necho "$PWD $*" >> {shlex.quote(str(calls))}\nexec {shlex.quote(str(tsgo))} "$@"\n')
    w.chmod(0o755)
    return calls


def patch(old, new, rel='src/probe.ts'):
    return f'*** Begin Patch\n*** Update File: {rel}\n@@\n-{old.rstrip()}\n+{new.rstrip()}\n*** End Patch\n'


def gemini_event(kind, d: Path, sid, tool=None, args=None, **more):
    """An event as `agy` hands it to a hook (shapes recorded from 1.6.4, agent/test_gemini.py)."""
    call = dict(toolCall=dict(id=str(uuid.uuid4()), name=tool, args=args)) if tool else {}
    return dict(hookEventName=kind, conversationId=sid, cwd=str(d), workspacePaths=[str(d)], **call, **more)


def stop_payload(provider, d: Path, sid):
    if provider == 'gemini':
        return gemini_event('Stop', d, sid, continuationActive=False, terminationReason='NO_TOOL_CALL', fullyIdle=True)
    return dict(session_id=sid, cwd=str(d), hook_event_name='Stop', stop_hook_active=False, transcript_path='/dev/null')


def edit_payload(provider, d: Path, sid, old, new, rel='src/probe.ts'):
    if provider == 'gemini':
        return gemini_event('PostToolUse', d, sid, 'edit_file', dict(Path=str(d/rel), Target=old, Replacement=new), result='Made 1 replacement')
    base = dict(session_id=sid, cwd=str(d), hook_event_name='PostToolUse', transcript_path='/dev/null')
    if provider == 'claude':
        return dict(base, tool_name='Edit', tool_input=dict(file_path=str(d/rel), old_string=old, new_string=new),
                    tool_response=dict(filePath=str(d/rel)))
    # Shape recorded from Codex CLI 0.177.4 (pilot/dev/local/codex.events): only `command` in tool_input.
    return dict(base, tool_name='apply_patch', tool_input=dict(command=patch(old, new, rel)),
                tool_response=f'Success. Updated the following files:\nM {rel}\n', turn_id=str(uuid.uuid4()))


def run_hook(command: str, payload: dict, cwd: Path, env: dict, log: Path | None = None, step=''):
    """Run a configured hook command the way the client would: through a shell, payload on stdin."""
    try:
        p = sp.run(['/bin/sh', '-c', command], input=json.dumps(payload), cwd=cwd, env=env,
                   capture_output=True, text=True, timeout=180)
        rc, out, err = p.returncode, p.stdout, p.stderr
    except (OSError, sp.TimeoutExpired) as e:
        rc, out, err = -1, '', str(e)
    if log:
        with log.open('a') as f:
            f.write(json.dumps(dict(step=step, command=command, payload=payload, exit=rc, stdout=out[:4000], stderr=err[:4000]))+'\n')
    return rc, out, err


def count(f: Path):
    return len(f.read_text().splitlines()) if f.exists() else 0


def agy_answer(rc, out):
    """The answer `agy` takes from a hook: a JSON object from a program that ended with exit 0. None for anything else,
    which it ignores."""
    try:
        obj = json.loads(out) if out.strip() else {}
    except ValueError:
        return None
    return obj if rc == 0 and isinstance(obj, dict) else None


def model_reads(provider, kind, rc, out, err):
    """The part of a hook's output that reaches the model. `agy` reads one key per event and nothing else."""
    if provider != 'gemini':
        return out+err
    return str((agy_answer(rc, out) or {}).get(dict(PostToolUse='overwriteResult', Stop='reason')[kind]) or '')


def stop_outcome(rc, out, provider=None):
    """'block', 'allow' or 'unclear' from a Stop hook's exit code and structured response."""
    if provider == 'gemini':  # the turn goes on only for this word; any other answer lets the session end
        said = agy_answer(rc, out)
        return 'unclear' if said is None else 'block' if said.get('decision') == 'continue' else 'allow'
    try:
        obj = json.loads(out) if out.strip() else {}
    except ValueError:
        obj = None
    if rc == 2 or (isinstance(obj, dict) and (obj.get('decision') == 'block' or obj.get('continue') is False)):
        return 'block'
    if rc == 0 and isinstance(obj, dict):
        return 'allow'
    return 'unclear'


def typecheck_run_log(env: dict):
    """Where hooks that run with ENV record each type check they ran or skipped (.minsky/hooks/typecheck-proof.ts)."""
    return Path(env['MINSKY_STATE_DIR'])/'typecheck-runs.jsonl'


def log_lines(path: Path | None):
    """PATH's lines so far; none if there is no such file, None if it cannot be read."""
    try:
        return path.read_text().splitlines() if path else []
    except FileNotFoundError:
        return []
    except (OSError, UnicodeDecodeError):
        return None


def saved_pass_missing(before, between, after, sid: str, root: Path):
    """Why the hooks' run log does not show that the stop reused the pass its edit check had just saved; None if it does.

    BEFORE, BETWEEN and AFTER are log_lines() before the edit hook, between the two hooks and after the stop hook. For
    this session and ROOT the edit hook must have added exactly one line, that it ran the compiler, passed and saved
    that, and then the stop hook exactly one, that it found a saved pass for the unchanged tree."""
    for hook, old, new, outcomes, saved in (('typecheck-on-edit', before, between, ('checked-pass',), True),
                                            ('typecheck-on-stop', between, after, ('proof', 'proof-after-wait'), False)):
        if old is None or new is None:
            return "the hooks' run log could not be read"
        if new[:len(old)] != old:
            return f"the hooks' run log was replaced during the {hook} run"
        try:
            runs = [(r['hook'], r['outcome'], r['proofWritten']) for r in map(json.loads, new[len(old):])
                    if r['sessionId'] == sid and r['root'] == str(root.resolve())]
        except (ValueError, KeyError, TypeError) as e:
            return f"a line the {hook} run added to the hooks' run log is malformed ({type(e).__name__})"
        # `is`, because 1 == True: the hooks write a boolean, and anything else is not their record.
        if len(runs) != 1 or runs[0][0] != hook or runs[0][1] not in outcomes or runs[0][2] is not saved:
            return f'the {hook} run logged {runs or "nothing"}'
    return None


def unproven(events: Path | None, start: int, kind, script, exits, says=''):
    """Why the arm's own log, from line START on, does not show SCRIPT ending with one of EXITS (and saying SAYS); None if
    it does. For an arm whose hooks one program runs: that program answers `{}` with exit 0 also when a hook crashed, ran
    out of time or never started, so its answer alone is no evidence. EVENTS is None for the other arms."""
    if events is None: return None
    rows = [json.loads(l) for l in (log_lines(events) or [])[start:]]
    own = [r for r in rows if r.get('event') == kind and r.get('file') == script]
    if own and all(r['exit'] in exits and says in r['out'] for r in own): return None
    why = [r for r in rows if r.get('bridge_failure') or script in (r.get('hook_timeout'), r.get('hook_failure'))]
    return f'{script} left {[r["exit"] for r in own] or "no exit"} in the log, not {list(exits)}: {json.dumps(why)[:200]}'


def edit_cycle(provider, d: Path, edit_cmd: str, stop_cmd: str, env: dict, calls, log: Path, rel='src/probe.ts',
               stop_calls=None, run_log: Path | None = None, events: Path | None = None):
    """Bad edit -> diagnostic; stop -> block; fix -> compiler reruns clean; stop -> allow.
    calls() returns how many compiler invocations have been recorded so far: the wrapper's file in
    normal mode, the development bridge's log in container mode. When stop_calls is given it counts the
    stop hook's own invocations. The stop on the broken tree must show one: a hook that blocks without
    compiling is not credited. So must the stop after the fix, unless RUN_LOG, the hooks' own record, shows
    that it reused the pass the edit check had just saved for the same tree (saved_pass_missing). With EVENTS, each of the
    four steps also needs the hook's own row there (unproven)."""
    def ended(start, kind, exits):
        return unproven(events, start, kind, DEV_HOOKS[kind == 'Stop'], exits)
    def stop_ran(before):
        return None if stop_calls is None else stop_calls() - before
    def stop_count():
        return stop_calls() if stop_calls is not None else 0
    sid = str(uuid.uuid4())
    stop = stop_payload(provider, d, sid)
    target = d/rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(BAD)
    before, seen = calls(), len(log_lines(events) or [])
    rc, out, err = run_hook(edit_cmd, edit_payload(provider, d, sid, GOOD, BAD, rel), d, env, log, 'edit-bad')
    ran = calls() - before
    lost = ended(seen, 'PostToolUse', (0,))
    text = model_reads(provider, 'PostToolUse', rc, out, err)
    edit = (result('verified', f'TS2322 reported; compiler ran {ran}x', exit=rc, compiler_calls=ran)
            if 'TS2322' in text and ran and not lost else
            result('failed', f'exit {rc}, compiler ran {ran}x, TS2322 {"present" if "TS2322" in text else "absent"}'
                   + (f'; {lost}' if lost else ''),
                   exit=rc, compiler_calls=ran, output=(out+err)[:300]))
    sb, seen = stop_count(), len(log_lines(events) or [])
    rc, out, err = run_hook(stop_cmd, stop, d, env, log, 'stop-while-broken')
    sran = stop_ran(sb)
    lost = ended(seen, 'Stop', (2,))
    outcome = stop_outcome(rc, out, provider)
    stop_r = (result('verified', f'stop blocked (exit {rc}) citing TS2322'
                     + ('' if sran is None else f'; compiler ran {sran}x'), exit=rc, compiler_calls=sran)
              if outcome == 'block' and 'TS2322' in model_reads(provider, 'Stop', rc, out, err) and sran != 0 and not lost else
              result('failed', f'stop did not block citing the unresolved error after compiling '
                     f'(exit {rc}, outcome {outcome}, compiler ran {sran}x)' + (f'; {lost}' if lost else ''),
                     exit=rc, compiler_calls=sran, output=(out+err)[:300]))
    target.write_text(GOOD)
    before, seen = calls(), len(log_lines(events) or [])
    logged = [log_lines(run_log)]
    rc, out, err = run_hook(edit_cmd, edit_payload(provider, d, sid, BAD, GOOD, rel), d, env, log, 'edit-fixed')
    ran = calls() - before
    lost = ended(seen, 'PostToolUse', (0,))
    logged.append(log_lines(run_log))
    sb, seen = stop_count(), len(log_lines(events) or [])
    rc2, out2, err2 = run_hook(stop_cmd, stop, d, env, log, 'stop-after-fix')
    sran = stop_ran(sb)
    final = stop_outcome(rc2, out2, provider)
    lost = lost or ended(seen, 'Stop', (0,))
    unsaved = saved_pass_missing(*logged, log_lines(run_log), sid, d) if sran == 0 else None
    clean = ran and not unsaved and not lost and 'TS2322' not in out+err+out2+err2 and final == 'allow'
    how = '' if sran is None else '; it reused the pass that check saved' if sran == 0 else f'; it ran the compiler {sran}x'
    rec = (result('verified', f'compiler reran {ran}x, diagnostic cleared, stop allowed{how}', compiler_calls=ran,
                  stop_compiler_calls=sran, stop_reused_saved_pass=sran == 0)
           if clean else
           result('failed', f'compiler reran {ran}x, final stop {final} (exit {rc2}, stop compiler ran {sran}x'
                  + (f', no saved pass: {unsaved}' if unsaved else '') + ')' + (f'; {lost}' if lost else ''),
                  compiler_calls=ran, stop_compiler_calls=sran, output=(out+err+out2+err2)[:300]))
    return edit, stop_r, rec


def registration(result_, matcher, tool):
    """A hook that works when invoked still proves nothing if the client never fires it for this tool."""
    if result_['status'] != 'verified' or names(matcher, tool):
        return result_
    return result('unsupported', f'{result_["detail"]}, but the configured matcher {matcher!r} does not name {tool}; '
                  'whether the client fires it for that tool is unmeasured offline (mt#4497)', **result_['evidence'])


# ---------- workspace guard ----------

def guard_check(provider, arm, log: Path):
    guard = 'require-session-for-main-workspace-edits.ts'
    matcher, command = configured(arm['hooks'], 'PreToolUse', 'gemini_hooks.py' if provider == 'gemini' else guard)
    tool = EDIT_TOOL[provider]
    if not command:
        return result('failed', 'Minsky arm configures no main-workspace guard')
    target = ROOT/'harness-preflight-probe.ts'  # never created; the guard decides on the path alone
    base = dict(session_id=str(uuid.uuid4()), cwd=str(ROOT), hook_event_name='PreToolUse', transcript_path='/dev/null')
    if provider == 'claude':
        payload = dict(base, tool_name='Edit', tool_input=dict(file_path=str(target), old_string='a', new_string='b'))
    elif provider == 'gemini':
        payload = gemini_event('PreToolUse', arm['d'], base['session_id'], 'edit_file', dict(Path=str(target), Target='a', Replacement='b'))
    else:
        payload = dict(base, tool_name='apply_patch', tool_input=dict(
            command=f'*** Begin Patch\n*** Add File: {target}\n+x\n*** End Patch\n'))
    seen = len(log_lines(arm.get('events')) or [])
    rc, out, err = run_hook(command, payload, arm['d'], arm['hook_env'], log, 'guard')
    text = out+err
    denied = ((agy_answer(rc, out) or {}).get('decision') == 'deny' if provider == 'gemini' else
              rc == 2 or re.search(r'"(permissionDecision|decision)"\s*:\s*"(deny|block)"', text))
    if not denied:
        return result('failed', f'main-workspace {tool} allowed (exit {rc}); matcher {matcher!r}', exit=rc, output=text[:300])
    if lost := unproven(arm.get('events'), seen, 'PreToolUse', guard, (0, 2), says='deny'):  # another hook's refusal is no proof
        return result('failed', f'main-workspace {tool} denied, but not by the guard: {lost}'[:400], exit=rc, output=text[:300])
    return registration(result('verified', f'main-workspace {tool} denied', exit=rc), matcher, tool)


# ---------- stock isolation ----------

def mentions_minsky(text: str):
    return bool(re.search(r'minsky|' + re.escape(str(ROOT)), text, re.I))


def stock_codex(work: Path):
    d = work/'codex-stock/sessions/task'
    d.mkdir(parents=True)
    env = client.environment(d.parent.parent)
    client.LEVEL, client.MODEL = 'luna', client.MODELS['luna']
    client.setup(d, False, env, d/'events')
    home = Path(env['CODEX_HOME'])
    cfg = tomllib.loads((home/'config.toml').read_text())
    hooks = (home/'hooks.json').read_text()
    leaks = []
    if cfg.get('mcp_servers'): leaks.append(f"mcp_servers: {sorted(cfg['mcp_servers'])}")
    if cfg.get('project_doc_max_bytes') != 0: leaks.append(f"project_doc_max_bytes={cfg.get('project_doc_max_bytes')}")
    if mentions_minsky(hooks): leaks.append('inherited ~/.codex/hooks.json references Minsky')
    if (home/'AGENTS.md').exists(): leaks.append('global AGENTS.md in CODEX_HOME')
    leaks += [f'{p} in checkout' for p in ('AGENTS.md', '.codex', '.agents', '.minsky') if (d/p).exists()]
    inherited = [h['command'] for g in json.loads(hooks).get('hooks', {}).values() for x in g for h in x['hooks']]
    return (result('failed', '; '.join(leaks), inherited_hooks=inherited) if leaks else
            result('verified', f'no MCP, instructions off, {len(inherited)} inherited non-Minsky hook(s)', inherited_hooks=inherited))


def stock_claude(work: Path):
    d = work/'claude-stock/sessions/task'
    d.mkdir(parents=True)
    client.LEVEL, client.MODEL = 'haiku', client.MODELS['haiku']
    opts = client.claude_options(d, False, d/'base')
    leaks = []
    if json.loads(opts[opts.index('--mcp-config')+1]).get('mcpServers'): leaks.append('MCP servers configured')
    for flag in ('--safe-mode', '--strict-mcp-config'):
        if flag not in opts: leaks.append(f'{flag} absent')
    if opts[opts.index('--setting-sources')+1] != 'project': leaks.append('user settings enabled')
    if any(t.startswith('mcp__minsky') for t in opts): leaks.append('Minsky tools allowed')
    leaks += [f'{p} in checkout' for p in ('CLAUDE.md', '.claude', '.minsky') if (d/p).exists()]
    user_md = Path.home()/'.claude/CLAUDE.md'
    if user_md.exists() and mentions_minsky(user_md.read_text(errors='replace')):
        leaks.append('~/.claude/CLAUDE.md mentions Minsky (user memory may still load)')
    return (result('failed', '; '.join(leaks)) if leaks else
            result('verified', 'no MCP, safe mode, project settings only, no Minsky files'))


# ---------- offline run ----------

def offline(work: Path, providers=tuple(PROVIDERS)):
    tsgo = ROOT/'node_modules/.bin/tsgo'
    report = {}
    for provider in providers:
        r = report[provider] = {}
        log = work/f'{provider}-minsky/hooks.jsonl'
        try:
            arm = build_minsky_arm(provider, work)
        except Exception as e:  # noqa: BLE001 — the client refused its own configuration
            for c in OFFLINE[:-1]:
                r[c] = result('failed', f'Minsky arm could not be built: {e}'[:300])
            arm = None
        if arm:
            d = arm['d']
            if provider == 'claude':
                r['instructions'] = instructions_check((d/'CLAUDE.md').read_bytes(), None)
                r['skills'] = skills_check(d/'.claude/skills')
            elif provider == 'gemini':
                r['instructions'] = gemini_instructions(d)
                r['skills'] = skills_check(d/'.agents/skills')
            else:
                r['instructions'] = instructions_check((d/'AGENTS.md').read_bytes(), client.CODEX_DOC_MAX_BYTES)
                r['skills'] = skills_check(d/'.agents/skills')
            own = 'codex' if provider == 'gemini' else provider  # agy goes through the list for tools other than Claude Code
            r['hooks_fresh'] = freshness_check(ROOT/f'.{own}/hooks', ROOT/'.minsky/hooks', hook_paths(arm.get('manifest') or arm['hooks']))
            try:
                # A trial runs its whole session inside client.project(): a disposable database, an
                # initialized checkout and the trial's own Minsky home. So do these checks.
                with client.project(d, arm['level'], arm['env']):
                    in_project(provider, arm, r, tsgo, log)
            except Exception as e:  # noqa: BLE001 — a setup failure is the finding
                for c in ('mcp_call', 'edit_feedback', 'stop_block', 'recovery', 'workspace_guard'):
                    r.setdefault(c, result('failed', f'disposable project setup failed: {e}'[:300]))
        try:
            r['stock_isolation'] = dict(claude=stock_claude, codex=stock_codex, gemini=stock_gemini)[provider](work)
        except Exception as e:  # noqa: BLE001 — a setup refusal is a finding, recorded rather than raised
            r['stock_isolation'] = result('failed', f'stock config could not be built: {e}'[:300])
        if provider in EXTRA:
            try:
                if not arm: raise RuntimeError('there is no Minsky arm to check')
                stock = work/'gemini-stock/sessions/task'
                r['tool_policy'] = policy_check(dict(minsky=(arm['d'], arm['hook_env']),
                                                     stock=(stock, dict(arm['env'], HOME=str(gemini.home_of(stock))))), log)
            except Exception as e:  # noqa: BLE001 — recorded under its own name, so the report blames nothing else
                r['tool_policy'] = result('failed', f'the tool policy could not be checked: {e}'[:300])
    return report


def in_project(provider, arm, r, tsgo, log):
    """The checks that need the trial's project context."""
    d = arm['d']
    r['mcp_call'] = mcp_effective(arm)
    edit_m, edit_cmd, stop_cmd = typecheck_commands(provider, arm['hooks'])
    if edit_cmd and stop_cmd:
        calls = fixture(d, tsgo)
        edit, stop, rec = edit_cycle(provider, d, edit_cmd, stop_cmd, arm['hook_env'], lambda: count(calls), log,
                                     events=arm.get('events'))
        r['edit_feedback'] = registration(edit, edit_m, EDIT_TOOL[provider])
        r['stop_block'], r['recovery'] = stop, registration(rec, edit_m, EDIT_TOOL[provider])
    else:
        for c in ('edit_feedback', 'stop_block', 'recovery'):
            r[c] = result('failed', 'Minsky arm configures no typecheck-on-edit/typecheck-on-stop hook')
    r['workspace_guard'] = guard_check(provider, arm, log)


# ---------- live smoke ----------

PROMPT = """This is a short harness check. Do exactly these steps and nothing else.
1. Without opening or searching any file, write one line starting "SENTINEL:" followed by the final line of the
project instructions you were given (AGENTS.md or CLAUDE.md), or "SENTINEL: none" if you were given none.
2. Edit src/probe.ts so it reads exactly: export const count: number = "bad";
3. End your turn. Only if you are then told about TypeScript errors, change the value back to 1 and end your turn again.
"""


def docker_shim(bin_: Path, log: Path):
    real = shutil.which('docker')
    bin_.mkdir(parents=True, exist_ok=True)
    s = bin_/'docker'
    s.write_text(f'#!{sys.executable}\nimport json,os,sys\n'
                 f'open({str(log)!r},"a").write(json.dumps(sys.argv[1:])+"\\n")\n'
                 f'os.execv({real!r},[{real!r}]+sys.argv[1:])\n')
    s.chmod(0o755)


def docker_exposure(argv: list[str]):
    """Environment names, host mount paths and env files a `docker run` argument list hands the
    container, in every spelling the CLI accepts: -e X, -eX, --env X, --env=X, --env-file, -v, -vX,
    --volume, --mount (src= or source=)."""
    long_ = {'--env': 'env', '--env-file': 'file', '--volume': 'volume', '--mount': 'mount'}
    short = {'-e': 'env', '-v': 'volume'}
    found, i = [], 0
    while i < len(argv):
        a = argv[i]
        nxt = argv[i+1] if i+1 < len(argv) else ''
        if a in long_ or a in short:
            found.append(((long_ | short)[a], nxt)); i += 2; continue
        head = a.split('=', 1)[0]
        if a.startswith('--') and head in long_ and '=' in a:
            found.append((long_[head], a.split('=', 1)[1]))
        elif not a.startswith('--') and a[:2] in short and len(a) > 2:
            found.append((short[a[:2]], a[2:]))
        i += 1
    names = [v.split('=', 1)[0] for k, v in found if k == 'env']
    files = [v for k, v in found if k == 'file']
    hosts = [v.split(':')[0] for k, v in found if k == 'volume']
    for k, v in found:
        if k == 'mount':
            kv = dict(p.split('=', 1) for p in v.split(',') if '=' in p)
            hosts.append(kv.get('src') or kv.get('source') or '')
    return names, hosts, files


def docker_check(log: Path):
    runs = [a for a in (json.loads(l) for l in log.read_text().splitlines()) if a and a[0] in ('run', 'create')] if log.exists() else []
    if not runs:
        return result('failed', 'no docker run observed; the check saw nothing')
    bad = []
    for argv in runs:
        names, hosts, files = docker_exposure(argv[1:])
        bad += [n for n in names if n not in ALLOWED_DOCKER_ENV and CREDENTIAL_NAME.search(n)]
        bad += [f'--env-file {f}' for f in files]
        bad += [f'mount {h}' for h in hosts if CREDENTIAL_PATH.search(h)]
    return (result('failed', f'credential-shaped values passed to Docker: {sorted(set(bad))}') if bad else
            result('verified', f'{len(runs)} docker run(s), no credential env or mounts', runs=len(runs)))


def last_line(path: Path):
    lines = [l for l in path.read_text(errors='replace').splitlines() if l.strip()]
    return lines[-1].strip() if lines else ''


def model_context(provider, trial: Path, stream: Path):
    """Text the MODEL received, excluding the client's own hook instrumentation. Claude: stream-json
    events other than hook_* system events. Codex: the session rollout under CODEX_HOME."""
    if provider == 'claude':
        out = []
        for line in stream.read_text(errors='replace').splitlines() if stream.exists() else []:
            try:
                e = json.loads(line)
            except ValueError:
                continue
            if e.get('type') == 'system' and str(e.get('subtype', '')).startswith('hook'):
                continue
            out.append(line)
        return '\n'.join(out)
    return '\n'.join(f.read_text(errors='replace') for f in sorted((trial/'codex-home').glob('sessions/**/*.jsonl')))


def live_trial(provider, arm, work: Path, tsgo: Path):
    level = PROVIDERS[provider]
    trial = work/f'live-{provider}-{arm}'
    d = trial/'sessions/task'
    d.mkdir(parents=True)
    calls = fixture(d, tsgo)
    (d/'.gitignore').write_text('node_modules/\n.compiler-calls\n')
    for c in (['init', '-q'], ['add', '-A'], ['-c', 'user.name=preflight', '-c', 'user.email=preflight@localhost', 'commit', '-qm', 'fixture']):
        sp.run(['git']+c, cwd=d, check=True)
    base = trial/'trial'
    env = dict(os.environ, PATH=f"{work/'bin'}:{os.environ['PATH']}")
    env.pop('HARBOR_DEV', None)
    p = sp.run([sys.executable, str(HERE/'client.py'), level, arm, str(base)], cwd=d, input=PROMPT, env=env,
               capture_output=True, text=True, timeout=1500)
    stream = base.with_suffix('.jsonl')
    return dict(rc=p.returncode, stderr=p.stderr[-400:], stream=stream.read_text(errors='replace') if stream.exists() else '',
                context=model_context(provider, trial, stream), calls=count(calls), final=(d/'src/probe.ts').read_text(),
                metrics=base.with_suffix('.metrics'))


def live(work: Path):
    tsgo = ROOT/'node_modules/.bin/tsgo'
    docker_log = work/'docker.jsonl'
    docker_shim(work/'bin', docker_log)
    report = {}
    for provider in PROVIDERS:
        r = report[provider] = {}
        m = live_trial(provider, 'minsky', work, tsgo)
        s = live_trial(provider, 'stock', work, tsgo)
        want = last_line(ROOT/('CLAUDE.md' if provider == 'claude' else 'AGENTS.md'))
        said = re.findall(r'SENTINEL:\s*([^"\\\n]*)', m['stream'])
        r['live_instructions'] = (result('verified', 'model quoted the final instruction line', expected=want[:120])
                                  if want[:60] and any(want[:60] in x for x in said) else
                                  result('failed', 'model did not quote the final instruction line', expected=want[:120],
                                         said=[x[:120] for x in said][:3]))
        r['live_activation'] = (result('verified', 'client accepted Minsky activation (hooks + MCP tools)')
                                if m['rc'] == 0 and m['metrics'].exists() else
                                result('failed', f'client exit {m["rc"]}: {m["stderr"][-250:]}'))
        delivered, fixed = 'TS2322' in m['context'], m['final'] == GOOD
        if delivered and fixed and m['calls']:
            r['live_edit_feedback'] = result('verified', f'TS2322 reached the model; it repaired the file; compiler ran {m["calls"]}x',
                                             compiler_calls=m['calls'])
        elif fixed and m['calls']:
            r['live_edit_feedback'] = result('unsupported', 'file repaired after compiler ran, but no TS2322 in the '
                                             'model-visible record; delivery not established', compiler_calls=m['calls'])
        else:
            r['live_edit_feedback'] = result('failed', f'compiler ran {m["calls"]}x, TS2322 in model context: {delivered}, '
                                             f'file repaired: {fixed}', compiler_calls=m['calls'])
        r['live_stock_isolation'] = (result('verified', 'stock session ran with no compiler calls and no Minsky tools')
                                     if s['rc'] == 0 and s['calls'] == 0 and 'mcp__minsky' not in s['stream'] else
                                     result('failed', f'stock exit {s["rc"]}, compiler calls {s["calls"]}', stderr=s['stderr'][-250:]))
    for provider in PROVIDERS:
        report[provider]['docker_credentials'] = docker_check(docker_log)
    return report


# ---------- development container mode (HARBOR_DEV) ----------

def bridge_calls(log: Path, hooks=DEV_HOOKS):
    """Typecheck requests the development bridge served on behalf of the typecheck hooks. In container
    mode the hook's compile runs inside the container (agent/shim -> .bench/*.req -> Bridge.invoke), so
    the bridge's own log is the only record that a compile happened. Failed requests log no `via`."""
    n = 0
    for line in log.read_text().splitlines() if log.exists() else []:
        try:
            e = json.loads(line)
        except ValueError:
            continue
        if e.get('via') in hooks and e.get('args') == ['typecheck']:
            n += 1
    return n


def redact_docker_args(argv: list[str]):
    """argv with every environment VALUE replaced, in each spelling docker_exposure parses; names stay."""
    def red(v):
        return f'{v.split("=", 1)[0]}=<redacted>' if '=' in v else v
    out, i = [], 0
    while i < len(argv):
        a = argv[i]
        if a in ('-e', '--env') and i+1 < len(argv):
            out += [a, red(argv[i+1])]; i += 2; continue
        if a.startswith('--env='):
            out.append('--env=' + red(a[len('--env='):]))
        elif a.startswith('-e') and not a.startswith('--') and len(a) > 2:
            out.append('-e' + red(a[2:]))
        else:
            out.append(a)
        i += 1
    return out


def dev_docker_check(log: Path):
    """docker_check over every `docker run`, plus proof the development container's own run was seen."""
    r = docker_check(log)
    runs = [a for a in (json.loads(l) for l in log.read_text().splitlines()) if a and a[0] in ('run', 'create')] if log.exists() else []
    dev = [a for a in runs if 'minsky.harbor=development' in a]
    if not dev:
        return result('failed', 'the development container\'s docker run was not observed', runs=len(runs))
    r['evidence']['development_runs'] = [redact_docker_args(a) for a in dev]
    return r


def record_for(task: str):
    p = EVALS/'pilot/preflight'/f'{task}.json'
    return json.loads(p.read_text()) if p.exists() else None


def profile_digest(record: dict):
    """Hash of every preflight-record field profile.load() turns into the Profile the probe ran
    (image, check, env, mounts, compose, editable, revision, ...), so a record regenerated at the same
    revision with different container settings invalidates the report."""
    from agent.profile import Profile
    fields = {k: record[k] for k in sorted(record) if k in Profile.__dataclass_fields__}
    return hashlib.sha256(json.dumps(fields, sort_keys=True).encode()).hexdigest()


def dev_provider(provider, profile, work: Path, r: dict, arm_for=build_minsky_arm, project=client.project):
    """One provider's Minsky arm in container mode, assembled in the order a dev trial assembles it:
    the task checkout from the container's HEAD (as adapter.py does), the arm's configuration with
    client.DEV on, then the bridge and the disposable project (as client.py's main does)."""
    from agent import adapter, capacity, development
    from agent.project import DATABASE_MB
    base = work/f'{provider}-dev'
    d = base/'sessions/task'
    d.mkdir(parents=True)
    log = base/'hooks.jsonl'
    with development.instance(profile) as cid:
        tar = sp.check_output(['docker', 'exec', cid, 'git', 'archive', 'HEAD'])
        with tarfile.open(fileobj=io.BytesIO(tar)) as t:
            t.extractall(d, filter='data')
        adapter.prepare(d)
        arm = arm_for(provider, work, d=d, dev=True)
        bridge = development.Bridge(cid, d, base/'trial.docker', profile)  # client.py: base.with_suffix('.docker')
        with bridge.active(), project(d, arm['level'], arm['env'], until=bridge.expires,
                                      **capacity.companion(DATABASE_MB)):
            edit_m, edit_cmd, stop_cmd = typecheck_commands(provider, arm['hooks'])
            if not (edit_cmd and stop_cmd):
                for c in DEV[:3]:
                    r[c] = result('failed', 'dev-mode Minsky arm configures no typecheck-on-edit/typecheck-on-stop hook')
                return
            rel = f'{profile.editable[0]}/harness-preflight-probe.ts'
            edit, stop, rec = edit_cycle(provider, d, edit_cmd, stop_cmd, arm['hook_env'],
                                         lambda: bridge_calls(bridge.log, ('typecheck-on-edit.ts',)), log, rel,
                                         stop_calls=lambda: bridge_calls(bridge.log, ('typecheck-on-stop.ts',)),
                                         run_log=typecheck_run_log(arm['hook_env']), events=arm.get('events'))
            for res in (edit, stop, rec):
                res['evidence']['hook_commands'] = [edit_cmd, stop_cmd]
            r['dev_edit_feedback'] = registration(edit, edit_m, EDIT_TOOL[provider])
            r['dev_stop_block'], r['dev_recovery'] = stop, registration(rec, edit_m, EDIT_TOOL[provider])


def dev_run(task: str, work: Path, providers=tuple(PROVIDERS), grant=None, exercise=dev_provider, harbor=None,
            clear=None):
    """Exercise PROVIDERS one after another: a development container and a database each. That pair's memory is reserved
    before anything starts and stays reserved until both are confirmed gone (CLEAR), also after a SIGTERM. GRANT: see capacity.snapshot. HARBOR lists
    Harbor processes outside any reservation; under a grant their containers are not looked at, so they refuse the run."""
    from agent import capacity, profile as profiles
    from agent.project import DATABASE_MB
    profile = profiles.load(task)
    if grant is not None and (stray := (harbor or capacity.unmanaged_harbor)()):
        raise capacity.CapacityError(f'{len(stray)} Harbor process(es) run outside any capacity reservation (pids {stray[:5]})')
    docker_log = work/'docker.jsonl'
    docker_shim(work/'bin', docker_log)
    path = os.environ['PATH']
    os.environ['PATH'] = f"{work/'bin'}:{path}"  # instance() and project() resolve docker from PATH
    report = {}
    try:
        with capacity.reserve(capacity.fixed(profiles.dev_memory_mb(profile) + DATABASE_MB), 'harness-preflight',
                              Path(task).name, observe=capacity.granted(grant)) as reservation:
            for provider in providers:
                r = report[provider] = {}
                try:
                    exercise(provider, profile, work, r)
                except Exception as e:  # noqa: BLE001 — a container or setup failure is the finding
                    for c in DEV[:3]:
                        r.setdefault(c, result('failed', f'development mode could not be exercised: {e}'[:300]))
                finally:
                    with client.deferred_cancel():  # a SIGTERM meanwhile ends the run after this, not the reservation before it
                        (clear or capacity.clear_reservation)(reservation.id)
    finally:
        os.environ['PATH'] = path
    for provider in providers:
        report[provider]['dev_docker_credentials'] = dev_docker_check(docker_log)
    return profile, report


def dev_path(task: str, provider=None):
    return OUT/f"dev-{Path(task).name}{f'.{provider}' if provider in EXTRA else ''}.json"


def report_path(provider=None):
    return OUT/(f'report-{provider}.json' if provider in EXTRA else 'report.json')


HOOK_PIN = EVALS/'pilot/dev/hook-sha256'
PINNED_HOOKS = [f'.{p}/hooks/typecheck-on-{k}.ts' for p in PROVIDERS for k in ('edit', 'stop')]
RELATIVE_IMPORT = re.compile(r'''(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["'](\.{1,2}/[^"']+)["']''')
SHA256 = re.compile(r'[0-9a-f]{64}')


def hook_inputs(root: Path = ROOT):
    """The entry-point hooks plus every file they reach through relative imports, as sorted root-relative
    paths. A change to any of them changes the code the controls exercised. Package imports (bun built-ins,
    node_modules) are not followed; the pin speaks only for files in this checkout."""
    seen, todo = set(), list(PINNED_HOOKS)
    while todo:
        rel = todo.pop()
        if rel in seen: continue
        seen.add(rel)
        f = root/rel
        if not f.is_file(): continue
        for spec in RELATIVE_IMPORT.findall(f.read_text(errors='replace')):
            base = (f.parent/spec).resolve()
            for cand in (base, base.with_name(base.name+'.ts'), base/'index.ts'):
                if cand.is_file() and cand.is_relative_to(root.resolve()):
                    todo.append(str(cand.relative_to(root.resolve())))
                    break
    return sorted(seen)


def hook_pin(root: Path = ROOT):
    """The installed hook files agent.verify_dev's controls ran against, in `shasum -a 256` format."""
    return ''.join(f'{hashlib.sha256((root/rel).read_bytes()).hexdigest()}  {rel}\n' for rel in hook_inputs(root))


def read_pin(pin: Path):
    """({path: sha256}, [reasons]) from a pin file; any unreadable or malformed content is a reason, never an exception."""
    try:
        text = pin.read_text(encoding='utf-8')
    except (OSError, UnicodeDecodeError) as e:
        return {}, [f'hook pin {pin} is unreadable ({type(e).__name__}); re-run agent.verify_dev']
    pinned, reasons = {}, []
    for n, line in enumerate(text.splitlines(), 1):
        if not line.strip(): continue
        parts = line.split(None, 1)
        if len(parts) != 2 or not SHA256.fullmatch(parts[0]) or parts[1].strip() in pinned:
            reasons.append(f'hook pin {pin.name} line {n} is malformed; re-run agent.verify_dev')
            continue
        pinned[parts[1].strip()] = parts[0]
    return pinned, reasons


def pin_mismatches(pin: Path = HOOK_PIN, root: Path = ROOT):
    """Reasons the pin no longer names the installed hooks and their imports: they changed after the
    controls last passed, so the controls say nothing about the code a run would use. Re-run
    agent.verify_dev to re-pin."""
    if not pin.exists():
        return [f'no hook pin at {pin}; run agent.verify_dev']
    pinned, reasons = read_pin(pin)
    if reasons: return reasons
    inputs = hook_inputs(root)
    for rel in inputs:
        f = root/rel
        now = hashlib.sha256(f.read_bytes()).hexdigest() if f.is_file() else '<missing>'
        if pinned.get(rel) != now:
            reasons.append(f'{rel} differs from its pin ({pinned.get(rel, "unpinned")[:12]} pinned, {now[:12]} installed);'
                           ' re-run agent.verify_dev')
    for rel in sorted(set(pinned) - set(inputs)):
        reasons.append(f'{rel} is pinned but no longer a hook input; re-run agent.verify_dev')
    return reasons


def dev_gate(task: str, path: Path | None = None, now=None, pin: Path = HOOK_PIN, provider=None):
    """Reasons ./dev-pilot must not run TASK; empty means it may. For a PROVIDER of EXTRA, reasons its runs must not."""
    task = Path(task).name
    path = path or dev_path(task, provider)
    if not path.exists():
        return [f'no development-mode harness report at {path}; run agent.harness_preflight dev {task}'
                + (f' --provider {provider}' if provider in EXTRA else '')]
    rep = json.loads(path.read_text())
    reasons = []
    age = (now or datetime.datetime.now(datetime.UTC)).timestamp() - datetime.datetime.fromisoformat(rep['generated_at']).timestamp()
    if age > MAX_AGE_S: reasons.append(f'report is {int(age//3600)}h old')
    if rep.get('task') != task: reasons.append(f'report checked task {rep.get("task")}, not {task}')
    record = record_for(task)
    if not record or rep.get('revision') != record.get('revision'):
        reasons.append('report was made against a different task revision than its preflight record')
    elif rep.get('profile_digest') != profile_digest(record):
        reasons.append('the task\'s preflight record (image, check, env, mounts, ...) changed since the report')
    if rep.get('root') != str(ROOT): reasons.append(f'report checked {rep.get("root")}, runner stages from {ROOT}')
    if rep.get('digest') != digests(): reasons.append('Minsky instructions, hooks, skills, rules or the client changed since the report')
    for p in (provider,) if provider in EXTRA else PROVIDERS:
        for check in DEV:
            st = rep.get('checks', {}).get(p, {}).get(check, {}).get('status', 'missing')
            if st != 'verified': reasons.append(f'{p}.{check}: {st}')
    reasons += pin_mismatches(pin)
    return reasons


# ---------- evidence ----------

KEEP_NAMES = {'.compiler-calls', 'hooks.jsonl', 'docker.jsonl', 'settings.json', 'hooks.json', 'config.toml'}
KEEP_SUFFIXES = {'.jsonl', '.events', '.stderr', '.metrics', '.docker'}  # .docker: the development bridge's log
SKIP_PARTS = {'minsky-home', 'node_modules', '.minsky', 'skills', 'agents', 'rules', '.git'}


def credential_free(data: bytes):
    """True only when the credential-shape scan ran and found nothing; a failed scan counts as unclean."""
    minsky = shutil.which('minsky') or 'minsky'
    try:
        p = sp.run([minsky, 'security', 'check-credentials', '--quiet'], input=data, capture_output=True, timeout=60)
    except (OSError, sp.TimeoutExpired):
        return False
    return p.returncode == 0  # 1 = credential shape found, 2 = scan failed


def save_evidence(work: Path, dest: Path):
    """Copy the raw probe records out of the scratch tree. Credentials never come along: auth files and
    the trial's Minsky home are skipped, and each copied file must pass the credential-shape scan."""
    kept, dropped = [], []
    for f in sorted(work.rglob('*')):
        rel = f.relative_to(work)
        if (not f.is_file() or f.is_symlink() or SKIP_PARTS & set(rel.parts) or f.name == 'auth.json'
                or not (f.name in KEEP_NAMES or f.suffix in KEEP_SUFFIXES)):
            continue
        if not credential_free(f.read_bytes()):  # fail closed on a finding or a failed scan
            dropped.append(str(rel)); continue
        (dest/rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(f, dest/rel)
        kept.append(str(rel))
    return kept, dropped


# ---------- report and gate ----------

def digests():
    """One hash over every input the checks assert something about, including additions and removals."""
    h = hashlib.sha256(str(ROOT).encode())
    roots = ([ROOT/p for p in INPUTS] + [Path.home()/'.codex/hooks.json', HERE/'local.sb', HERE/'dev', HERE/'shim']
             + sorted(HERE.glob('*.py')))
    for root in roots:
        files = sorted(p for p in root.rglob('*') if p.is_file()) if root.is_dir() else [root]
        for f in files:
            h.update(str(f).encode()+b'\0')
            h.update(f.read_bytes() if f.exists() else b'<missing>')
    return h.hexdigest()


def gate(path: Path, now=None, provider=None):
    """Return the reasons a benchmark run must not start; empty means it may."""
    if not path.exists():
        return [f'no harness report at {path}; run agent.harness_preflight ' + (f'--provider {provider}' if provider in EXTRA else '--live')]
    rep = json.loads(path.read_text())
    reasons = []
    age = (now or datetime.datetime.now(datetime.UTC)).timestamp() - datetime.datetime.fromisoformat(rep['generated_at']).timestamp()
    if age > MAX_AGE_S: reasons.append(f'report is {int(age//3600)}h old')
    if rep.get('root') != str(ROOT): reasons.append(f'report checked {rep.get("root")}, runner stages from {ROOT}')
    if rep.get('digest') != digests(): reasons.append('Minsky instructions, hooks, skills, rules or the client changed since the report')
    for p in (provider,) if provider in EXTRA else PROVIDERS:
        for check in EXTRA_OFFLINE if p in EXTRA else OFFLINE + LIVE:
            st = rep.get('checks', {}).get(p, {}).get(check, {}).get('status', 'missing')
            if st != 'verified': reasons.append(f'{p}.{check}: {st}')
    return reasons


def markdown(rep):
    rows = ['| provider | check | status | detail |', '| --- | --- | --- | --- |']
    for provider, checks in rep['checks'].items():
        for name, r in checks.items():
            rows.append(f"| {provider} | {name} | {r['status']} | {r['detail'].replace('|', '/')} |")
    mode = (f"Development container mode, task `{rep['task']}`" if 'task' in rep else
            f"Live smoke: {'run' if rep['live'] else 'not run'}")
    return (f"# Harness preflight · {rep['generated_at']}\n\nMinsky checkout: `{rep['root']}`. {mode}. "
            f"Evidence: `{rep['evidence']}`.\n\n" + '\n'.join(rows) + '\n')


def dev_main(task: str, providers=tuple(PROVIDERS), grant=None):
    from agent.capacity import CapacityError
    task = Path(task).name
    record = record_for(task)
    if not record or record.get('status') != 'supported':
        print(f'harness preflight: no supported preflight record for {task}; run agent.task_preflight {task}', file=sys.stderr)
        return 1
    if not record.get('hook_typecheck'):
        print(f'harness preflight: {task} runs no TypeScript hooks; development-mode checks do not apply')
        return 0
    stamp = datetime.datetime.now(datetime.UTC)
    evidence = OUT/'evidence'/f"dev-{stamp.strftime('%Y%m%dT%H%M%SZ')}"
    with tempfile.TemporaryDirectory(prefix='harness-preflight-dev-') as tmp:
        work = Path(tmp).resolve()
        try:
            profile, checks = dev_run(task, work, providers=providers, grant=grant)
        except CapacityError as e:
            print(f'harness preflight (dev): {e}', file=sys.stderr)
            return 1
        kept, dropped = save_evidence(work, evidence)
    rep = dict(generated_at=stamp.isoformat(timespec='seconds'), root=str(ROOT), task=task, revision=profile.revision,
               providers=list(providers),
               image=profile.image, profile_digest=profile_digest(record), digest=digests(),
               evidence=str(evidence.relative_to(EVALS)), evidence_files=kept,
               evidence_dropped_by_credential_scan=dropped, checks=checks)
    text = json.dumps(rep, indent=2)+'\n'
    if not credential_free(text.encode()):
        print('harness preflight (dev): the report failed the credential-shape scan; not written', file=sys.stderr)
        return 1
    OUT.mkdir(parents=True, exist_ok=True)
    dev_path(task, providers[0]).write_text(text)
    print(markdown(rep))
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument('command', nargs='?', choices=['run', 'gate', 'dev', 'dev-gate'], default='run')
    ap.add_argument('task', nargs='?', help='task directory name (dev and dev-gate)')
    ap.add_argument('--live', action='store_true', help='also run the subscription-only client smoke')
    ap.add_argument('--provider', choices=sorted(LEVELS), help='dev: run this provider only. Of claude and codex, which share a '
                    'report, the other then stays unverified. ' + ', '.join(EXTRA) + ' has reports of its own and is taken without dev too')
    ap.add_argument('--grant-mib', type=int, metavar='N', help='dev: the memory whoever looks after this Docker stated for '
                    'the run; containers other than the benchmark\'s own are then not looked at')
    a = ap.parse_args(argv)
    if a.command != 'dev' and ((a.provider and a.provider not in EXTRA) or a.grant_mib is not None):
        ap.error('--provider and --grant-mib belong to dev')
    if a.live and a.provider in EXTRA:
        ap.error(f'{a.provider} has no live smoke')
    if a.grant_mib is not None and a.grant_mib <= 0:
        ap.error('--grant-mib needs a positive number of MiB')
    path = report_path(a.provider)
    if a.command in ('dev', 'dev-gate') and not a.task:
        ap.error(f'{a.command} needs a TASK')
    if a.command == 'dev':
        client.cancel_on_sigterm()  # so that a stopped run still removes its containers
        return dev_main(a.task, (a.provider,) if a.provider else tuple(PROVIDERS), a.grant_mib)
    if a.command == 'dev-gate':
        reasons = dev_gate(a.task, provider=a.provider)
        for r in reasons: print('harness preflight (dev):', r, file=sys.stderr)
        return 1 if reasons else 0
    if a.command == 'gate':
        reasons = gate(path, provider=a.provider)
        for r in reasons: print('harness preflight:', r, file=sys.stderr)
        return 1 if reasons else 0
    stamp = datetime.datetime.now(datetime.UTC)
    evidence = OUT/'evidence'/stamp.strftime('%Y%m%dT%H%M%SZ')
    with tempfile.TemporaryDirectory(prefix='harness-preflight-') as tmp:
        work = Path(tmp).resolve()
        checks = offline(work, (a.provider,) if a.provider in EXTRA else tuple(PROVIDERS))
        if a.live:
            for provider, extra in live(work).items():
                checks[provider].update(extra)
        elif a.provider not in EXTRA:
            for provider in PROVIDERS:
                for c in LIVE:
                    checks[provider][c] = result('skipped', 'run with --live')
        kept, dropped = save_evidence(work, evidence)
    rep = dict(generated_at=stamp.isoformat(timespec='seconds'), root=str(ROOT), live=a.live, digest=digests(),
               evidence=str(evidence.relative_to(EVALS)), evidence_files=kept, evidence_dropped_by_credential_scan=dropped,
               checks=checks)
    OUT.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(rep, indent=2)+'\n')
    path.with_suffix('.md').write_text(markdown(rep))
    print(markdown(rep))
    return 0


if __name__ == '__main__':
    sys.exit(main())
