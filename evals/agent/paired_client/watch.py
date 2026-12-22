"""Agent container, a user the worker cannot signal or trace. Started by the host around the client.

Prints the kernel's view of every worker process seen while stdin is open, then what is left one second after it closes.
"""
import json
import os
import sys
import threading
import time

WORKER = 10001
FIELDS = ("Name", "PPid", "Uid", "Gid", "CapEff", "CapBnd", "NoNewPrivs")


def processes():
    out = {}
    for d in filter(str.isdigit, os.listdir("/proc")):
        try:
            with open(f"/proc/{d}/status") as f:
                st = dict(line.split(":", 1) for line in f if ":" in line)
            if int(st["Uid"].split()[0]) == WORKER:
                out[int(d)] = {k: " ".join(st[k].split()) for k in FIELDS}
        except (OSError, KeyError):
            pass  # exited while being read
    return out


before, seen, done = set(processes()), {}, threading.Event()
threading.Thread(target=lambda: (sys.stdin.read(), done.set()), daemon=True).start()
print("ready", flush=True)
while not done.wait(.1):
    seen.update({p: r for p, r in processes().items() if p not in before})
time.sleep(1)
print(json.dumps(dict(seen=seen, left={p: r for p, r in processes().items() if p not in before})), flush=True)
