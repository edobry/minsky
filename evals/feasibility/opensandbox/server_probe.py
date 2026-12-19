"""The real opensandbox-server (Docker runtime) on loopback, driven only with requests it must refuse.

The server process is real; it connects to the local Docker daemon and lists containers at startup. Every
create request below is constructed to fail validation BEFORE the server touches Docker (lifecycle/poolRef,
timeout ceiling, secureAccess, network-policy/credential-proxy checks all run before image pull or container
create: opensandbox_server/services/docker/docker_service.py create_sandbox). So the probe pulls no image and
creates no container, network or volume; it checks that by counting OpenSandbox-labelled containers before
and after. The server runs with a disposable HOME, config, sqlite store and log directory, a synthetic API key,
and an ephemeral port on 127.0.0.1. It is stopped and reaped at the end.

Preconditions (the probe refuses to start otherwise): the shared probe lock is free, at least 12 GiB of disk
is free, and no container already carries the `opensandbox.io/id` label, because the server's startup
`_restore_existing_sandboxes` would adopt and expire such containers.
"""
from __future__ import annotations
from pathlib import Path
import asyncio, json, os, socket, subprocess, sys, tempfile, time, urllib.error, urllib.request

from .common import EGRESS_IMAGE, EXECD_IMAGE, MEASURED, UNSUPPORTED, UNVERIFIED, evidence, probe_lock, synthetic

LABEL = 'opensandbox.io/id'
MAX_TIMEOUT_S = 3600


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def docker_host() -> str:
    out = subprocess.run(['docker', 'context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'],
                         capture_output=True, text=True, timeout=30)
    if out.returncode or not out.stdout.strip():
        raise RuntimeError(f'docker context inspect failed: {out.stderr.strip()[:200]}')
    return out.stdout.strip()


def labelled_containers() -> int:
    """How many containers (any state) carry the OpenSandbox id label. Prints no container data."""
    out = subprocess.run(['docker', 'ps', '-aq', '--filter', f'label={LABEL}'], capture_output=True, text=True,
                         timeout=30)
    if out.returncode:
        raise RuntimeError(f'docker ps failed: {out.stderr.strip()[:200]}')
    return len(out.stdout.split())


def write_config(d: Path, port: int, api_key: str) -> Path:
    cfg = d/'server.toml'
    cfg.write_text(f'''[server]
host = "127.0.0.1"
port = {port}
api_key = "{api_key}"
max_sandbox_timeout_seconds = {MAX_TIMEOUT_S}

[log]
level = "WARNING"
file_enabled = false

[runtime]
type = "docker"
execd_image = "{EXECD_IMAGE}"

[store]
type = "sqlite"
path = "{d/'opensandbox.db'}"

[storage]
allowed_host_paths = ["{d/'no-binds'}"]

[docker]
network_mode = "bridge"
publish_host = "127.0.0.1"
port_range_min = 40000
port_range_max = 60000
no_new_privileges = true

[ingress]
mode = "direct"

[egress]
image = "{EGRESS_IMAGE}"
mode = "dns"
''')
    return cfg


class Server:
    def __init__(self, work: Path):
        self.work, self.port, self.key = work, _free_port(), synthetic('server-key')
        self.home = work/'home'; self.home.mkdir()
        self.cfg = write_config(work, self.port, self.key)
        self.base = f'http://127.0.0.1:{self.port}'
        self.p = None

    def start(self, wait_s=60):
        binary = Path(sys.executable).with_name('opensandbox-server')
        env = {'PATH': os.environ['PATH'], 'HOME': str(self.home), 'LANG': 'C.UTF-8', 'DOCKER_HOST': docker_host(),
               'NO_PROXY': '127.0.0.1,localhost'}
        self.log = (self.work/'server.log').open('w')
        t = time.monotonic()
        self.p = subprocess.Popen([str(binary), '--config', str(self.cfg)], env=env, stdout=self.log,
                                  stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, cwd=self.work)
        while time.monotonic() - t < wait_s:
            if self.p.poll() is not None:
                raise RuntimeError(f'server exited {self.p.returncode}: {self.tail()}')
            try:
                if self.request('GET', '/health', auth=False)[0] == 200:
                    return round(time.monotonic() - t, 2)
            except OSError:
                pass
            time.sleep(0.25)
        raise RuntimeError(f'server not healthy in {wait_s}s: {self.tail()}')

    def tail(self) -> str:
        if not self.log.closed:
            self.log.flush()
        return (self.work/'server.log').read_text()[-1500:]

    def request(self, method, path, body=None, auth=True):
        data = json.dumps(body).encode() if body is not None else None
        headers = {'content-type': 'application/json'}
        if auth:
            headers['OPEN-SANDBOX-API-KEY'] = self.key
        req = urllib.request.Request(self.base + path, data=data, method=method, headers=headers)
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(req, timeout=30) as r:
                return r.status, json.loads(r.read() or b'null')
        except urllib.error.HTTPError as e:
            raw = e.read()
            try:
                return e.code, json.loads(raw)
            except ValueError:
                return e.code, raw.decode()[:300]

    def stop(self):
        if self.p and self.p.poll() is None:
            self.p.terminate()
            try:
                self.p.wait(timeout=20)
            except subprocess.TimeoutExpired:
                self.p.kill(); self.p.wait(timeout=10)
        if self.p:
            self.log.close()
        return self.p.returncode if self.p else None


def _create(image='example/task:1', **extra):
    """A create body in the shape Harbor's adapter sends (see wire.py), with a bounded timeout."""
    return {'image': {'uri': image}, 'timeout': 600, 'resourceLimits': {'cpu': '1', 'memory': '512Mi'},
            'entrypoint': ['tail', '-f', '/dev/null'], 'metadata': {'session_id': 'mt5488-probe'}, **extra}


def _msg(body) -> str:
    if isinstance(body, dict):
        d = body.get('detail', body)
        return (d.get('message') if isinstance(d, dict) else str(d)) or str(body)
    return str(body)


async def _harbor_create(server: Server) -> tuple:
    """Harbor's own OpenSandboxEnvironment.start() against the real server, with Harbor's defaults."""
    from .wire import harbor_environment
    env, _ = harbor_environment(server.base.removeprefix('http://'), server.key, synthetic('anthropic'))
    try:
        await env.start(force_build=False)
        return 'started', None
    except Exception as e:  # noqa: BLE001 - the refusal IS the measurement
        return type(e).__name__, str(e)[:400]


def refusals(server: Server) -> dict:
    out = {}
    code, body = server.request('GET', '/v1/sandboxes', auth=False)
    out['unauthenticated_list'] = evidence(MEASURED, status=code, refused=code == 401)
    code, body = server.request('GET', '/v1/sandboxes')
    out['authenticated_list'] = evidence(MEASURED, status=code, items=len((body or {}).get('items', [])) if
                                         isinstance(body, dict) else None)
    t = time.monotonic()
    kind, msg = asyncio.run(_harbor_create(server))
    out['harbor_default_timeout'] = evidence(MEASURED, refused=kind != 'started', error=kind, message=msg,
                                             seconds=round(time.monotonic() - t, 2), detail=(
        f"Harbor sends timeout=86400 (its sandbox_timeout default); this server's max is {MAX_TIMEOUT_S}s"))
    cases = {
        'secure_access_on_docker': _create(secureAccess=True),
        'pool_ref_on_docker': _create(extensions={'poolRef': 'mt5488-pool'}),
        # Refused in _ensure_network_policy_support because [egress].mode is "dns", before any Docker call.
        'credential_proxy_without_dns_nft': _create(
            credentialProxy={'enabled': True},
            networkPolicy={'defaultAction': 'deny', 'egress': [{'action': 'allow', 'target': 'api.anthropic.com'}]}),
        'timeout_over_server_max': _create(timeout=MAX_TIMEOUT_S + 1),
    }
    for name, body in cases.items():
        code, resp = server.request('POST', '/v1/sandboxes', body)
        out[name] = evidence(MEASURED, status=code, message=_msg(resp))
    # Revocation and vault routes exist and are authenticated; their effect needs a live sandbox.
    for name, path in (('egress_policy_route', '/v1/sandboxes/mt5488-none/networkpolicy'),
                       ('credential_vault_route', '/v1/sandboxes/mt5488-none/credential-vault')):
        code, resp = server.request('GET', path)
        anon, _ = server.request('GET', path, auth=False)
        out[name] = evidence(MEASURED, status=code, unauthenticated_status=anon, message=_msg(resp))
    return out


def run(lock_wait_s: float = 0) -> dict:
    report: dict = {}
    with probe_lock(wait_s=lock_wait_s):
        before = labelled_containers()
        report['preexisting_opensandbox_containers'] = before
        if before:
            return dict(report, skipped=evidence(UNVERIFIED, detail=(
                'containers carrying opensandbox.io/id exist; the server would adopt them at startup')))
        with tempfile.TemporaryDirectory(prefix='mt5488-server-') as td:
            server = Server(Path(td).resolve())
            ok = False
            try:
                report['startup_seconds'] = server.start()
                report['refusals'] = refusals(server)
                ok = True
            finally:
                report['server_exit'] = server.stop()
                report['server_reaped'] = server.p is not None and server.p.poll() is not None
                if not ok and (Path(td)/'server.log').exists():
                    report['server_log_tail'] = server.tail()  # access log lines only; the key is never logged
        report['opensandbox_containers_after'] = labelled_containers()
    report['no_containers_created'] = report['opensandbox_containers_after'] == before
    return report


def live_sandbox_blocker() -> dict:
    """Why no sandbox was created: the Docker runtime's execd is published to host ports without auth."""
    return evidence(UNSUPPORTED, detail=(
        'On the Docker runtime, bridge mode publishes execd (44772) and, with networkPolicy, the egress sidecar '
        'API to host ports (services/docker/networking.py). execd token auth and secureAccess exist only on the '
        'Kubernetes runtime; Docker refuses secureAccess (measured above). publish_host=127.0.0.1 narrows exposure '
        'to loopback but leaves an unauthenticated remote-exec endpoint for every host process, which this task '
        'forbids. Missing piece: OpenSandbox on Kubernetes (execd auth + secureAccess via the gateway) or an '
        'authenticating proxy in front of execd.'))


if __name__ == '__main__':
    print(json.dumps(run(), indent=1, default=str))
