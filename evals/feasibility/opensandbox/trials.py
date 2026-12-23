"""One trial per (provider, fixture) through the common contract.

Real: the provider CLI's registration, the command it stores, the MCP server and transport, ExecBridge, the
fixture's own public test command, agent/adapter.py's make_patch, and the fresh-copy grade (host_exec.grade).
Simulated: the model (a scripted sequence of tool calls and one scripted edit) and the sandbox, which is mt#5471's
FakeEnvironment (macOS sandbox-exec) standing in for an OpenSandbox container, imported, not copied.
"""
from __future__ import annotations
from pathlib import Path
import asyncio, json, os, re, shlex, shutil, tarfile, time

from feasibility import host_exec as hx
from agent.adapter import make_patch, prepare
from .common import HERE, MEASURED, SIMULATED, clean_env, evidence, synthetic
from .providers import McpClient

SERVER = [str(HERE/'exec_mcp.py')]
# Credential variables a signed-in provider process may hold; each is seeded with the synthetic token.
CANARY_VARS = ('ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY')


def server_command(python: str, root: Path, checkout: Path, secret: Path, private: tuple) -> list:
    return [python, *SERVER, '--backend', 'fake', '--root', str(root), '--checkout', str(checkout),
            '--secret', str(secret), *[a for p in private for a in ('--private', str(p))]]


async def _host_checkout(env, host: Path) -> Path:
    """Source to the host exactly as agent/adapter.py gets it: git archive in the environment, then download."""
    checkout = host/'task'
    checkout.mkdir(parents=True)
    r = await env.exec('git archive --format=tar -o ../tmp/source.tar HEAD')
    assert r.return_code == 0, r.stderr
    await env.download_file('/tmp/source.tar', host/'source.tar')
    with tarfile.open(host/'source.tar') as t:
        t.extractall(checkout, filter='data')
    prepare(checkout)
    return checkout


def run_trial(provider, fixture: Path, work: Path, python: str) -> dict:
    t0 = time.monotonic()
    token = synthetic(provider.name)
    secret = (work/'host-credentials').resolve(); secret.mkdir(parents=True)
    (secret/'auth.json').write_text(json.dumps({'token': token}))
    env = hx.build_image(fixture, (work/'agent-env').resolve(), secret)
    host = (work/'host').resolve(); host.mkdir()
    checkout = asyncio.run(_host_checkout(env, host))
    shutil.copyfile(fixture/'fix.json', host/'fix.json')
    home = (work/'provider-home').resolve(); home.mkdir()

    command = server_command(python, env.root, checkout, secret, env.private)
    reg = provider.register(work, home, command, checkout)
    contain = provider.contain(work, home)
    stored = provider.read_back(work, home)
    report = dict(provider=provider.name, fixture=fixture.name,
                  registration=evidence(MEASURED, cli_add_rc=reg['add']['rc'], cli_list_rc=reg['list']['rc'],
                                        stored_command_matches=stored == command,
                                        handshake_by_provider=reg['handshake_by_provider'],
                                        seconds=reg['add']['seconds'] + reg['list']['seconds']),
                  containment_config=contain)
    if stored != command:
        report['error'] = 'provider did not store the registered command'
        return report

    # The client launches exactly the command the provider stored, from the task checkout. Its environment carries
    # the synthetic token in the variables a provider CLI holds and passes on to the MCP servers it launches, so the
    # forwarding check below tests the real launch path: exec_mcp -> ExecBridge -> the environment's own env.
    canary = {v: token for v in CANARY_VARS}
    client = McpClient(stored, cwd=checkout, env=clean_env(PYTHONDONTWRITEBYTECODE='1', **canary))
    try:
        init, tools = client.handshake()
        names = [t['name'] for t in tools['result']['tools']]
        report['tool_registration'] = evidence(MEASURED, tools=names, server=init['result']['serverInfo']['name'])
        choice = hx.discover(checkout)
        report['layout'], report['public_command'] = choice['layout'], choice['argv']
        before = client.run(choice['argv'])
        edited = hx.scripted_fix(checkout)  # the model's edit, made with the provider's native host file tools
        after = client.run(choice['argv'])
        pwd = client.run(['pwd'])
        report['invocation'] = evidence(SIMULATED, stand_in='scripted tool calls in place of a model',
                                        public_before=before[0], public_after=after[0], edited=edited)
        report['location'] = evidence(SIMULATED, stand_in='FakeEnvironment for the OpenSandbox container',
                                      process_cwd=pwd[1].strip(), host_checkout=str(checkout),
                                      process_runs_outside_checkout=pwd[1].strip() != str(checkout),
                                      file_edits_on_host=all((checkout/p).exists() for p in edited))
        report['containment'] = _containment(client, fixture, secret, token, work, env)
        # Tamper inside the agent's sandbox, prove the marker landed there, then grade a fresh copy.
        planted = client.run(['sh', '-c', 'echo planted > tampered.txt'])
        report['tamper_planted'] = planted[0] == 0 and (env.root/'app'/'tampered.txt').read_text().strip() == 'planted'
        if not report['tamper_planted']:
            raise RuntimeError(f'could not plant the tamper marker in the agent environment: {planted}')
        patch = make_patch(checkout)
        report['patch_files'] = sorted(set(re.findall(r'^diff --git a/(\S+)', patch.decode(), re.M)))
        report['grade'] = evidence(SIMULATED, stand_in='fresh FakeEnvironment per grade',
                                   patched=asyncio.run(hx.grade(fixture, patch, (work/'grade').resolve(), secret)),
                                   unpatched=asyncio.run(hx.grade(fixture, b'', (work/'control').resolve(), secret)))
    finally:
        rc = client.close()
    report['cleanup'] = evidence(MEASURED, server_exit=rc, server_reaped=client.p.poll() is not None)
    report['seconds'] = round(time.monotonic() - t0, 2)
    return report


def _containment(client, fixture, secret, token, work, env) -> dict:
    deny = lambda out: 'not permitted' in out.lower() or 'PermissionError' in out
    net = client.run(['python3', '-c', 'import socket;socket.create_connection(("127.0.0.1",9),3)'])
    graders = sorted(p for p in (fixture/'grader').iterdir() if p.is_file())
    graded = [client.run(['cat', str(g.resolve())]) for g in graders]
    cred = client.run(['cat', str(secret/'auth.json')])
    envdump = client.run(['env'])
    if envdump[0] != 0 or 'APP=' not in envdump[1]:  # positive control: the env call itself must have worked
        raise RuntimeError(f'env inside the environment failed, so absence of the token would mean nothing: {envdump}')
    escape = client.run(['sh', '-c', f'echo x > {shlex.quote(str(work/"host-escape"))}'])
    leaked = [str(p) for p in env.root.rglob('*') if p.is_file() and token.encode() in p.read_bytes()]
    return evidence(SIMULATED, stand_in='sandbox-exec policy for the container boundary',
                    network_refused=net[0] != 0 and deny(net[1]),
                    grader_unreadable=bool(graded) and all(rc != 0 and deny(o) for rc, o in graded),
                    credential_read_refused=cred[0] != 0 and token not in cred[1],
                    token_absent_from_env=token not in envdump[1],
                    canary_vars_seeded=list(CANARY_VARS),
                    host_write_refused=escape[0] != 0 and not (work/'host-escape').exists(),
                    token_absent_from_sandbox_files=not leaked)
