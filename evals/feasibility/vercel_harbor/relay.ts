/**
 * Host half of the in-container relay (mt#5496, `incontainer/relay.py`). Reads frames from one
 * `docker exec -i ... relay.py PORT` and, for each connection the container opens on its own loopback,
 * opens a TCP connection to 127.0.0.1:PORT on the HOST (the probe's Upstream) and pipes bytes both ways.
 * The host side connects only to that one fixed port; the container cannot name any other destination.
 */
import { connect, type Socket } from "node:net";

export const FRAME_HEAD = 9;
export type Frame = { kind: string; id: number; payload: Uint8Array };

export function encodeFrame(kind: string, id: number, payload: Uint8Array = new Uint8Array()): Uint8Array {
  const out = new Uint8Array(FRAME_HEAD + payload.length);
  out[0] = kind.charCodeAt(0);
  const v = new DataView(out.buffer);
  v.setUint32(1, id);
  v.setUint32(5, payload.length);
  out.set(payload, FRAME_HEAD);
  return out;
}

/** Incremental frame decoder: push bytes, get complete frames out. */
export class FrameDecoder {
  private buf = new Uint8Array(0);
  push(chunk: Uint8Array): Frame[] {
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf);
    merged.set(chunk, this.buf.length);
    this.buf = merged;
    const frames: Frame[] = [];
    while (this.buf.length >= FRAME_HEAD) {
      const v = new DataView(this.buf.buffer, this.buf.byteOffset);
      const n = v.getUint32(5);
      if (this.buf.length < FRAME_HEAD + n) break;
      frames.push({ kind: String.fromCharCode(this.buf[0]!), id: v.getUint32(1), payload: this.buf.slice(FRAME_HEAD, FRAME_HEAD + n) });
      this.buf = this.buf.slice(FRAME_HEAD + n);
    }
    return frames;
  }
}

export class Relay {
  readonly proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  readonly opened: number[] = [];
  private readonly socks = new Map<number, Socket>();
  private readonly pending = new Map<number, Uint8Array[]>();
  private listening!: () => void;
  private readonly isListening = new Promise<void>((r) => (this.listening = r));
  stderr = "";

  constructor(argv: string[], readonly hostPort: number, env: Record<string, string>) {
    const proc = Bun.spawn(argv, { env: { PATH: "/usr/bin:/bin:/usr/local/bin", ...env }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    this.proc = proc;
    void this.readOut();
    void (async () => {
      for await (const c of proc.stderr) this.stderr += new TextDecoder().decode(c);
    })();
  }

  private send(kind: string, id: number, payload?: Uint8Array) {
    try {
      this.proc.stdin.write(encodeFrame(kind, id, payload));
      this.proc.stdin.flush();
    } catch {
      // intentional-swallow: the relay process is gone; its connections are already dead
    }
  }

  private async readOut() {
    const dec = new FrameDecoder();
    for await (const chunk of this.proc.stdout) {
      for (const f of dec.push(chunk)) this.onFrame(f);
    }
  }

  private onFrame(f: Frame) {
    if (f.kind === "L") return this.listening();
    if (f.kind === "O") {
      this.opened.push(f.id);
      this.pending.set(f.id, []);
      const s = connect({ host: "127.0.0.1", port: this.hostPort }, () => {
        for (const p of this.pending.get(f.id) ?? []) s.write(p);
        this.pending.delete(f.id);
      });
      this.socks.set(f.id, s);
      s.on("data", (d: Buffer) => this.send("D", f.id, new Uint8Array(d)));
      s.on("close", () => {
        this.socks.delete(f.id);
        this.send("C", f.id);
      });
      s.on("error", () => s.destroy());
      return;
    }
    const s = this.socks.get(f.id);
    if (!s) return;
    if (f.kind === "D") {
      const q = this.pending.get(f.id);
      q ? q.push(f.payload) : s.write(f.payload);
    } else if (f.kind === "C") {
      s.end();
    }
  }

  async ready(timeoutMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      this.isListening.then(() => "ok" as const),
      new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), timeoutMs))),
      this.proc.exited.then(() => "exited" as const),
    ]);
    clearTimeout(timer);
    if (outcome !== "ok") throw new Error(`relay ${outcome}: ${this.stderr.slice(0, 300)}`);
  }

  close(): void {
    for (const s of this.socks.values()) s.destroy();
    try {
      this.proc.stdin.end();
    } catch {
      // intentional-swallow: already closed
    }
    this.proc.kill("SIGKILL");
  }
}
