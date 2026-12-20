"""In-container loopback relay for mt#5496: the task container has NO network (`--network none`), so the
native CLI's one permitted peer (the host's scripted model + egress recorder, `upstream.ts`) is reached over
the stdio of a single `docker exec -i` instead of a socket. Listens on 127.0.0.1:PORT inside the container's own
loopback and multiplexes every accepted connection over stdin/stdout.

Frame: 1-byte type, 4-byte connection id, 4-byte length (big-endian), payload.
  container -> host: L (listening), O (open), D (data), C (closed)
  host -> container: D (data), C (close)
Standard library only; runs on the images' own python3 (3.9 and 3.11 measured). No host port is published,
nothing outside the container can connect to the listener, and the relay only ever speaks to the host process
that started it.
"""
import os, socket, struct, sys, threading

PORT = int(sys.argv[1])
out = sys.stdout.buffer
out_lock = threading.Lock()
conns = {}
conns_lock = threading.Lock()


def send(kind, cid, payload=b''):
    with out_lock:
        out.write(kind + struct.pack('>II', cid, len(payload)) + payload)
        out.flush()


def pump(cid, s):
    try:
        while True:
            data = s.recv(65536)
            if not data:
                break
            send(b'D', cid, data)
    except OSError:
        pass
    finally:
        send(b'C', cid)
        with conns_lock:
            conns.pop(cid, None)
        try:
            s.close()
        except OSError:
            pass


def read_exact(f, n):
    buf = b''
    while len(buf) < n:
        chunk = f.read(n - len(buf))
        if not chunk:
            return None
        buf += chunk
    return buf


def from_host():
    f = sys.stdin.buffer
    while True:
        head = read_exact(f, 9)
        if head is None:
            os._exit(0)  # host side went away: stop relaying entirely
        kind, cid, n = head[:1], *struct.unpack('>II', head[1:])
        payload = read_exact(f, n) if n else b''
        with conns_lock:
            s = conns.get(cid)
        if s is None:
            continue
        try:
            if kind == b'D':
                s.sendall(payload)
            elif kind == b'C':
                s.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass


def main():
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(('127.0.0.1', PORT))
    srv.listen(64)
    threading.Thread(target=from_host, daemon=True).start()
    send(b'L', 0)
    cid = 0
    while True:
        s, _ = srv.accept()
        cid += 1
        with conns_lock:
            conns[cid] = s
        send(b'O', cid)
        threading.Thread(target=pump, args=(cid, s), daemon=True).start()


main()
