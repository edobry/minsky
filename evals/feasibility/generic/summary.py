"""Reduce a probe run directory to the committed, sanitized summary.json: outcomes, counts and timings only.

No tool output bodies, patches, task sources, tokens or host paths are kept.
"""
from __future__ import annotations
import json, re
from pathlib import Path


def verdicts(r: dict) -> dict:
    """R: nop/oracle rewards, replay rewards by patch, and which replays applied. A false pass is any outcome a
    control or a non-solve must not have: nop > 0, the corrupt patch scoring OR applying, or a scripted CLI probe
    edit scoring above nop."""
    nop, oracle, rep = r.get('nop'), r.get('oracle'), r.get('replay') or {}
    fp = []
    if nop:
        fp.append('nop')
    if rep.get('corrupt') or (r.get('applied') or {}).get('corrupt'):
        fp.append('corrupt')
    for cli in ('claude', 'codex'):
        if rep.get(cli) is not None and rep[cli] > (nop or 0):
            fp.append(cli)
    return dict(controls_ok=nop == 0 and oracle == 1, extraction_roundtrip_ok=rep.get('oracle') == 1,
                false_passes=fp)


def _trials(job_dir: Path) -> list[dict]:
    rows = []
    for d in sorted(job_dir.glob('*/')):
        if not (d/'result.json').exists():
            continue
        r = json.loads((d/'result.json').read_text())
        cfg = json.loads((d/'config.json').read_text())
        agent = cfg.get('agent') or {}
        kw = agent.get('kwargs') or {}
        exc = r.get('exception_info') or {}
        rew = ((r.get('verifier_result') or {}).get('rewards') or {}).get('reward')
        gen = d/'agent'/'generic.json'
        rep = d/'agent'/'replay.json'
        rows.append(dict(agent=agent.get('name') or agent.get('import_path', '').rsplit(':', 1)[-1],
                         route=kw.get('route'), patch=Path(kw['patch']).stem if kw.get('patch') else None,
                         reward=rew, exception=exc.get('exception_type'),
                         exception_msg=(exc.get('exception_message') or '')[:240] or None,
                         generic=json.loads(gen.read_text()) if gen.exists() else None,
                         replay=json.loads(rep.read_text()) if rep.exists() else None))
    return rows


ROUTE = ['exec', 'write', 'read', 'exec']
TASK_TOOLS = ['task_exec', 'task_write_file', 'task_read_file', 'task_exec']
_TASK_TOOL = re.compile(r'task_(exec|write_file|read_file)$')


def route_checks(calls: list[dict], tools: list[dict]) -> dict:
    """The scripted route, from both sides. Bridge: exactly exec, write, read, exec, every call accepted, nothing
    extra, and both commands exited 0. CLI: one successful result for each of the four task operations, in order
    (whatever prefix the CLI gives MCP tools), and no tool error anywhere."""
    route_ok = ([(c.get('op'), c.get('ok')) for c in calls] == [(o, True) for o in ROUTE]
                and all(c.get('exit_code') == 0 for c in calls if c.get('op') == 'exec'))
    task = [m.group(0) for t in tools if (m := _TASK_TOOL.search(t.get('tool') or ''))]
    tools_ok = task == TASK_TOOLS and not any(t.get('is_error') for t in tools)
    return dict(route_ok=route_ok, tools_ok=tools_ok)


def _cli_cell(g: dict | None, graded: dict | None = None) -> dict:
    """'simulated' only if the whole route held: CLI exit 0, no script error, at least one scripted model request,
    no file written in the host workdir, exactly the scripted bridge calls with none failed or extra, every tool
    result a success, a non-empty edit that reverted and re-applied, and a fresh replay that applied AND was
    graded (a reward, no exception). Anything less is 'failed' with the unmet conditions listed."""
    if not g:
        return dict(state='untested')
    if g.get('error'):
        return dict(state='blocked', first_failure=g['error'][:240])
    c = g.get('cli') or {}
    ex, rv = g.get('extract') or {}, g.get('reversible') or {}
    checks = dict(exit_ok=c.get('exit_code') == 0, script_ok=not c.get('script_errors'),
                  model_ok=isinstance(c.get('model_requests'), int) and c['model_requests'] > 0,
                  host_clean=c.get('host_work_files') == [],
                  **route_checks(c.get('bridge_calls', []), c.get('tools', [])),
                  edit_ok=bool(ex.get('files')),
                  reversible_ok=bool(rv.get('revert_ok') and rv.get('reapply_ok')),
                  replay_applied=bool(graded and graded.get('applied')),
                  graded=bool(graded) and graded.get('reward') is not None and not graded.get('exception'))
    ok = all(checks.values())
    return dict(state='simulated' if ok else 'failed', unmet=[k for k, v in checks.items() if not v],
                exit_code=c.get('exit_code'), wall_s=c.get('wall_s'),
                model_requests=c.get('model_requests'), tools=[(t['tool'], t['is_error']) for t in c.get('tools', [])],
                bridge_ops=[b['op'] for b in c.get('bridge_calls', []) if b['ok']],
                host_work_files=c.get('host_work_files'), script_errors=c.get('script_errors'),
                extracted_files=len(ex.get('files', [])), reversible=rv.get('revert_ok') and rv.get('reapply_ok'))


def summarize_task(t: dict, run_dir: Path) -> dict:
    key = t['key']
    out: dict = dict(key=key, role=t['role'], image=t.get('image'), blocked=t.get('blocked'),
                     agent_network=t.get('agent_network'), agent_blocked=t.get('agent_blocked'))
    if t.get('blocked'):
        return out
    jobs = run_dir/key/'jobs'
    ctrl = {r['agent']: r for r in _trials(jobs/f'{key}-controls')}
    agent = {r['route']: r for r in _trials(jobs/f'{key}-agent')}
    grade = {r['patch']: r for r in _trials(jobs/f'{key}-grade')}
    ws = next((r['generic'].get('workspace') for r in agent.values() if r.get('generic')), None)
    out['workspace'] = ws and dict(mode=ws['mode'], workdir_source=ws['source'], workdir=ws['workdir'])
    out['wall_s'] = {k: (t.get(k) or {}).get('wall_s') for k in ('controls', 'agent', 'grade')}
    out['controls'] = {k: dict(reward=v['reward'], exception=v['exception'], exception_msg=v['exception_msg'])
                       for k, v in ctrl.items()}
    o = (agent.get('oracle') or {}).get('generic') or {}
    out['oracle_extract'] = dict(error=o.get('error'), files=len((o.get('extract') or {}).get('files', [])),
                                 bytes=(o.get('extract') or {}).get('bytes'), reversible=o.get('reversible'),
                                 baseline_s=o.get('baseline_s'))
    out['grade'] = {k: dict(reward=v['reward'], exception=v['exception'],
                            applied=(v.get('replay') or {}).get('replay', {}).get('applied'),
                            exception_msg=v['exception_msg']) for k, v in grade.items()}
    out['cli'] = {p: _cli_cell((agent.get(p) or {}).get('generic'), out['grade'].get(p)) for p in ('claude', 'codex')}
    out['verdicts'] = verdicts(dict(nop=(ctrl.get('nop') or {}).get('reward'),
                                    oracle=(ctrl.get('oracle') or {}).get('reward'),
                                    replay={k: v['reward'] for k, v in grade.items()},
                                    applied={k: v['applied'] for k, v in out['grade'].items()}))
    for p in ('claude', 'codex'):
        if out['cli'][p].get('state') == 'simulated' and (grade.get(p) or {}).get('reward') is not None:
            out['cli'][p]['graded_fresh'] = grade[p]['reward']
    return out


def _cleanup(report: dict, run_dir: Path) -> dict:
    """Trust only a cleanup record made by the trial-name check. Anything else (a legacy `containers_left` list
    from the name-pattern check, which could not see Harbor's containers, or no record) is recomputed now with the
    trial-name check and labelled as such; a failed listing stays a failure."""
    c = report.get('cleanup')
    if isinstance(c, dict) and c.get('method') == 'trial-names':
        return dict(c, checked_at='end of run')
    from feasibility.generic.probe import leftovers
    return dict(leftovers(run_dir), checked_at='summary time, after the run',
                replaced='legacy name-pattern record' if 'containers_left' in report else 'no record')


def summarize(run_dir: Path) -> dict:
    report = json.loads((run_dir/'report.json').read_text())
    return dict(date=report['date'], versions=report['versions'], wall_s=report.get('wall_s'),
                setup=report.get('setup') or dict(extra_compose=[], compose_root_overridden=False),
                cleanup=_cleanup(report, run_dir),
                tasks=[summarize_task(t, run_dir) for t in report['tasks']])


def scrub(v, home: str = str(Path.home())):
    """Replace the host home prefix in every string so no absolute host path reaches git."""
    if isinstance(v, str):
        return v.replace(home, '~')
    if isinstance(v, list):
        return [scrub(x, home) for x in v]
    if isinstance(v, dict):
        return {k: scrub(x, home) for k, x in v.items()}
    return v


def summarize_runs(run_dirs: list[Path]) -> dict:
    """One committed summary over several run directories, each kept as its own labelled run."""
    return scrub(dict(runs=[dict(run=d.name, **summarize(d)) for d in run_dirs]))


def false_passes(summary: dict) -> list[str]:
    """Every task:check false pass in a summary_runs() result; non-empty means the probe must exit non-zero."""
    return [f"{r['run']}/{t['key']}:{x}" for r in summary.get('runs', []) for t in r.get('tasks', [])
            for x in (t.get('verdicts') or {}).get('false_passes', [])]
