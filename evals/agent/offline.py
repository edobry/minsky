"""A controlled offline client for verifying the launch path without a model (mt#5443).

    uv run --locked python pilot/matrix.py --provider claude --models haiku --efforts high \\
        --repeats 1 --task suite/v2/tasks/<id> --offline-client [--execute]

pilot/matrix.py --offline-client puts Offline<Haiku|Luna|Gemini><Stock|Minsky> in the Harbor job in place of
the model adapters. Everything else is the benchmark's own path: the matrix's gates, its job split
and launch environment, Harbor, agent/adapter.py's checkout, prompt and patch replay, and the
independent grader. In development mode the client starts the task's container and bridge exactly
as agent/client.py does, then runs `./dev check` from the checkout the way a model's shell command
would, so a Docker command is exercised from each arm. It edits nothing, so grading scores the
unchanged checkout. It calls no model and uses no subscription quota; its trials are not benchmark
results.
"""
from pathlib import Path
import json, os, subprocess as sp, sys

LEVELS = {'claude': 'haiku', 'codex': 'luna', 'gemini': 'gemini'}
DEV_COMMAND = ['./dev', 'check']


def observed_environment(env, prompt):
    """What the client was handed: the evidence that the launch carried the right task and settings."""
    return dict(harbor_dev=env.get('HARBOR_DEV'), task=env.get('HARBOR_DEV_TASK'), model=env.get('HARBOR_MODEL'),
                effort=env.get('HARBOR_EFFORT'), frozen_dir=bool(env.get('HARBOR_FROZEN_DIR')),
                development_prompt='./dev check' in prompt, dev_protocol=env.get('HARBOR_DEV_PROTOCOL'))


# The adapter's own instructions start here; everything before them is the task's public issue text.
HARNESS_INSTRUCTIONS = 'Use only the current disposable source checkout.'


def grading_tests_in_prompt(profile, prompt):
    """Grading-patch test paths named in the harness's instructions (mt#5470): it must be none."""
    harness = prompt.split(HARNESS_INSTRUCTIONS, 1)[1] if HARNESS_INSTRUCTIONS in prompt else prompt
    return sorted(t for t in {*profile.public_tests, *profile.hidden_tests} if t in harness)


def bridged(log: Path):
    """Requests the bridge served for the client, excluding its own baseline check."""
    if not log.exists():
        return []
    rows = [json.loads(l) for l in log.read_text().splitlines() if l.strip()]
    return [r for r in rows if r.get('via') not in (None, 'baseline')]


def main(level, arm, logpath):
    d, base = Path.cwd(), Path(logpath)
    prompt = sys.stdin.read()
    level = level.removeprefix('offline_')
    row = dict(offline=True, provider=next(p for p, lv in LEVELS.items() if lv == level), arm=arm, outcome='completed',
               hooks=0, mcp_tools=0, environment=observed_environment(os.environ, prompt))
    error = None
    try:
        if os.getenv('HARBOR_DEV') == '1':
            from contextlib import ExitStack
            from agent.development import instance, Bridge
            from agent.profile import load
            profile = load(os.environ['HARBOR_DEV_TASK'])
            row['grading_tests_in_prompt'] = grading_tests_in_prompt(profile, prompt)
            with ExitStack() as stack:
                cid = stack.enter_context(instance(profile, trial=os.environ.get('HARBOR_DEV_TRIAL')))
                bridge = Bridge(cid, d, base.with_suffix('.docker'), profile)
                stack.enter_context(bridge.active())
                p = sp.run(DEV_COMMAND, cwd=d, capture_output=True, text=True, timeout=400)
                served = bridged(bridge.log)
                infra = list(bridge.infra)
            row['dev_command'] = dict(args=DEV_COMMAND, rc=p.returncode, output=(p.stdout + p.stderr)[:2000],
                                      bridged=[dict(via=r['via'], args=r['args'], rc=r['rc']) for r in served])
            if not served:
                raise RuntimeError('./dev check never reached the development container')
            if infra:  # mt#5445: same rule as agent/client.py
                raise RuntimeError('Development container failure: ' + infra[0])
    except BaseException as e:  # the record is written on every exit path, like agent/client.py's
        error = e
        row.update(outcome='infra_error', error=f'{type(e).__name__}: {e}'[:400])
    base.with_suffix('.metrics').write_text(json.dumps(row, default=str))
    if error is not None:
        raise error


if __name__ == '__main__':
    main(*sys.argv[1:4])
else:
    from agent.adapter import MacAgent

    class OfflineAgent(MacAgent):
        """Harbor-facing classes: names are 'offline_<level>-<arm>', so the adapter passes 'offline_<level>' on."""
        client = Path(__file__).resolve()

        def validate(self, arm, row):
            # No model ran, so neither arm can show Minsky activity; only the client's own outcome is checked.
            if not row.get('offline') or row.get('outcome') != 'completed':
                raise ValueError(f"Offline client failed: {row.get('error', row.get('outcome'))}")

    def _offline(level, arm):
        name = f'offline_{level}-{arm}'
        return type(f'Offline{level.capitalize()}{arm.capitalize()}', (OfflineAgent,), {'name': staticmethod(lambda: name)})

    OfflineHaikuStock, OfflineHaikuMinsky = _offline('haiku', 'stock'), _offline('haiku', 'minsky')
    OfflineLunaStock, OfflineLunaMinsky = _offline('luna', 'stock'), _offline('luna', 'minsky')
    OfflineGeminiStock, OfflineGeminiMinsky = _offline('gemini', 'stock'), _offline('gemini', 'minsky')
