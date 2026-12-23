"""Harbor's OpenSandbox adapter: capability checks and the exact create request it sends.

Both parts run the real Harbor 0.29.0 OpenSandboxEnvironment and the real OpenSandbox 1.3.1 SDK. The wire
capture points them at a loopback endpoint that records each request and answers 400, so no sandbox server is
involved: the request bytes are measured, the server's answer is simulated. A synthetic provider key goes in
Harbor's persistent_env, the way Harbor's installed agents hand credentials to an environment.
"""
from __future__ import annotations
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import asyncio, json, tempfile, threading, time

from harbor.environments.opensandbox import OpenSandboxEnvironment
from harbor.models.task.config import EnvironmentConfig, NetworkMode, NetworkPolicy
from harbor.models.trial.paths import TrialPaths

from .common import MEASURED, SIMULATED, UNSUPPORTED, evidence, synthetic

_TMP = tempfile.TemporaryDirectory(prefix='mt5488-harbor-')  # holds trial dirs for the process lifetime


def harbor_environment(domain: str, api_key: str, provider_key: str | None = None, *, image='example/task:1',
                       dockerfile=False, compose=False, network: NetworkPolicy | None = None, protocol='http'):
    root = Path(tempfile.mkdtemp(dir=_TMP.name))
    envdir = root/'environment'; envdir.mkdir()
    if dockerfile:
        (envdir/'Dockerfile').write_text('FROM scratch\n')
    if compose:
        (envdir/'docker-compose.yaml').write_text('services: {main: {image: scratch}}\n')
    cfg = EnvironmentConfig(docker_image=image, workdir='/app')
    env = OpenSandboxEnvironment(environment_dir=envdir, environment_name='mt5488', session_id='mt5488__env',
                                 trial_paths=TrialPaths(root/'trial'), task_env_config=cfg, domain=domain,
                                 api_key=api_key, protocol=protocol,
                                 persistent_env={'ANTHROPIC_API_KEY': provider_key} if provider_key else None,
                                 network_policy=network or NetworkPolicy(network_mode=NetworkMode.NO_NETWORK))
    return env, root


def _attempt(**kw) -> dict:
    try:
        env, _ = harbor_environment('127.0.0.1:1', 'unused', **kw)
        return dict(accepted=True, capabilities=env.capabilities.model_dump())
    except Exception as e:  # noqa: BLE001 - the refusal is the measurement
        return dict(accepted=False, error=type(e).__name__, message=str(e)[:300])


def capabilities() -> dict:
    """What Harbor's adapter accepts, refuses, and can express, without any network."""
    prebuilt = _attempt()
    caps = prebuilt.get('capabilities', {})
    nonet, _ = harbor_environment('127.0.0.1:1', 'unused')
    public, _ = harbor_environment('127.0.0.1:1', 'unused', network=NetworkPolicy(network_mode=NetworkMode.PUBLIC))
    sdk = nonet._load_opensandbox()
    return dict(
        prebuilt_image=evidence(MEASURED, **prebuilt),
        dockerfile_only=evidence(MEASURED, **_attempt(image=None, dockerfile=True)),
        compose=evidence(MEASURED, **_attempt(image=None, compose=True)),
        no_definition=evidence(MEASURED, **_attempt(image=None)),
        no_network_policy=evidence(MEASURED, sent=str(nonet._build_network_policy(sdk))),
        public_network_policy=evidence(MEASURED, sent=str(public._build_network_policy(sdk))),
        model_only_allowlist=evidence(UNSUPPORTED, **_attempt(network=NetworkPolicy(
            network_mode=NetworkMode.ALLOWLIST, allowed_hosts=['api.anthropic.com']))),
        dynamic_network_policy=evidence(UNSUPPORTED if not caps.get('dynamic_network_policy') else MEASURED,
                                        value=caps.get('dynamic_network_policy'),
                                        detail='no phase switch, so no timed revocation through Harbor'),
        credential_proxy=evidence(UNSUPPORTED, detail=(
            'OpenSandboxEnvironment.start() calls Sandbox.create without credential_proxy, and the adapter has no '
            'option for it; the vault is reachable only through the SDK directly')),
        mounted=evidence(MEASURED, value=caps.get('mounted')),
    )


class _Capture(BaseHTTPRequestHandler):
    seen: list = []

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get('content-length') or 0))
        _Capture.seen.append(dict(path=self.path, api_key_header=self.headers.get('OPEN-SANDBOX-API-KEY'),
                                  body=json.loads(body or b'{}')))
        self.send_response(400); self.send_header('content-type', 'application/json'); self.end_headers()
        self.wfile.write(b'{"code":"MT5488::CAPTURED","message":"capture only"}')

    do_GET = do_POST

    def log_message(self, *a):
        pass


def capture() -> dict:
    """Run Harbor's start() against the capture endpoint and report the create request it sent."""
    _Capture.seen = []
    srv = ThreadingHTTPServer(('127.0.0.1', 0), _Capture)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    key, provider = synthetic('osb-key'), synthetic('anthropic')
    t = time.monotonic()
    try:
        env, _ = harbor_environment(f'127.0.0.1:{srv.server_port}', key, provider)
        try:
            asyncio.run(env.start(force_build=False))
            outcome = 'started'
        except Exception as e:  # noqa: BLE001
            outcome = type(e).__name__
    finally:
        srv.shutdown(); srv.server_close()
    creates = [s for s in _Capture.seen if s['path'] == '/v1/sandboxes']
    first = creates[0]['body'] if creates else {}
    return evidence(MEASURED, server=SIMULATED, outcome=outcome, create_attempts=len(creates),
                    seconds_until_give_up=round(time.monotonic() - t, 2),
                    api_key_sent=bool(creates) and creates[0]['api_key_header'] == key,
                    provider_key_in_env_plaintext=first.get('env', {}).get('ANTHROPIC_API_KEY') == provider,
                    timeout_s=first.get('timeout'), network_policy=first.get('networkPolicy'),
                    secure_access=first.get('secureAccess'), credential_proxy='credentialProxy' in first,
                    entrypoint=first.get('entrypoint'), resource_limits=first.get('resourceLimits'),
                    body_keys=sorted(first))
