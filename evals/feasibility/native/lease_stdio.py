#!/usr/bin/env python3
"""Codex environments.toml `program`: a stdio pipe to a fresh exec-server inside the lease.

Codex launches a stdio environment's program and speaks exec-server JSON-RPC over its stdin/stdout
(codex-rs/exec-server/src/environment_toml.rs, rust-v0.179.0). This program asks the lease broker for a raw
exec-server session and relays bytes both ways until either side closes. Standalone; MT5487_BROKER names the
broker socket.
"""
import json, os, socket, sys, threading


def main():
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.connect(os.environ['MT5487_BROKER'])
    s.sendall(json.dumps(dict(op='exec_server')).encode() + b'\n')

    def up():
        for chunk in iter(lambda: os.read(0, 65536), b''):s.sendall(chunk)
        s.shutdown(socket.SHUT_WR)
    threading.Thread(target=up, daemon=True).start()
    for chunk in iter(lambda: s.recv(65536), b''):
        os.write(1, chunk)
    return 0


if __name__ == '__main__':
    sys.exit(main())
