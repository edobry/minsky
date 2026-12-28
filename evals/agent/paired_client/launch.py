"""Agent container, worker user. Replace this process with the native client.

    launch.py -- <prompt>

The command and environment were written by the trusted side to launch.json, which the worker can read and not change.
The prompt is the argument the host's process launcher was given, so what the host records is what the client receives.
exec keeps the pid, so the client IS the process the host started.
"""
import hashlib
import json
import os
import sys

WORKER, GROUP = 10001, 10002
status = dict(line.rstrip("\n").split(":\t", 1) for line in open("/proc/self/status") if ":\t" in line)
if (os.getuid(), os.geteuid(), os.getgid()) != (WORKER, WORKER, GROUP):
    sys.exit("launch: not the worker user")
if int(status["CapEff"], 16) or int(status["CapBnd"], 16) or status["NoNewPrivs"].strip() != "1":
    sys.exit("launch: unexpected privilege")
with open("/opt/relay-app/launch.json") as f:
    spec = json.load(f)
if len(sys.argv) != 3 or sys.argv[1] != "--" or hashlib.sha256(os.fsencode(sys.argv[2])).hexdigest() != spec["promptSha256"]:
    sys.exit("launch: not the reviewed prompt")
for name in (".claude", ".codex", "tmp"):
    os.makedirs(os.path.join(spec["env"]["HOME"], name), mode=0o750, exist_ok=True)
os.umask(0o002)  # the service edits the same tree through the shared group
os.dup2(os.open("/dev/null", os.O_RDONLY), 0)
os.chdir("/testbed")
os.execve(spec["argv"][0], [*spec["argv"], *sys.argv[1:]], spec["env"])
