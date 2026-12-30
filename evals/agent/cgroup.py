"""A Docker container's memory counters. Needs only the standard library: client.py runs as a plain script, where the
agent package may not be importable."""
import subprocess as sp

def counters(text):
    """'oom_kill 1\\npeak_bytes 5331120128\\nlimit_bytes max' -> {'oom_kill': 1, 'peak_bytes': 5331120128}."""
    out={}
    for line in text.splitlines():
        parts=line.split()
        if len(parts)==2 and parts[1].isdigit():out[parts[0]]=int(parts[1])
    return out

def cgroup(cid, run=sp.run):
    """Container CID's cgroup memory counters (memory.events, plus peak and limit in bytes); {} if unreadable."""
    script='cat /sys/fs/cgroup/memory.events; echo peak_bytes $(cat /sys/fs/cgroup/memory.peak 2>/dev/null); echo limit_bytes $(cat /sys/fs/cgroup/memory.max)'
    try:
        p=run(['docker','exec',cid,'sh','-c',script],capture_output=True,text=True,timeout=20)
        if p.returncode==0:return counters(p.stdout)
        # The container itself died (the OOM killer can choose its init process): read its final state.
        p=run(['docker','inspect','--format','{{.State.Running}} {{.State.OOMKilled}} {{.State.ExitCode}}',cid],capture_output=True,text=True,timeout=20)
    except (OSError,sp.SubprocessError):
        return {}
    state=p.stdout.split() if p.returncode==0 else []
    if len(state)!=3:return {}
    return dict(container_running=int(state[0]=='true'),container_oom_killed=int(state[1]=='true'),container_exit=int(state[2]))
