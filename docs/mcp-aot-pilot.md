# Local MCP AOT pilot

**Keep JavaScript as the MCP default.** AOT used less resident memory in both comparisons.
Throughput, CPU and latency varied enough on this shared host that neither build consistently
won on those measures. Repeat under representative concurrency and database load before
considering any switch.

## Reproduce

Use a macOS checkout with dependencies installed and Bun 1.5.0 on PATH. Run all three commands
from the same revision. The pilot trusts the local build outputs, so rebuild both first.

```sh
bun run build
bun scripts/build-aot.ts
bun scripts/pilot-mcp-aot.ts
```

The [native builder](cli-aot-build.md) compiles the source graph with `--compile --aot`.
The pilot uses an ephemeral IPv4 loopback port and the v2 MCP client. Each process gets a
fresh private directory as HOME and working directory, a minimal PATH and a random bearer.
No database, Docker, external credentials or deployment is needed.

## Results

Bun 1.5.0 on macOS arm64. Rows are in launch order. Connect includes spawn, an unauthenticated
POST rejected with HTTP 401, and authenticated initialization. Each row cycles through
`debug_echo`, `repo_read_file` on a synthetic text fixture and `debug_listMethods`, with
one outstanding call, 30 warmups and 3,000 measured calls. Latencies include client processing
and result checks. CPU is the server process's cumulative CPU time difference from macOS
`ps` over that interval, RSS is its ending resident memory.

| Build | Connect ms | Calls/s | p50 ms | p95 ms | p99 ms | CPU ms | RSS MiB |
| ----- | ---------: | ------: | -----: | -----: | -----: | -----: | ------: |
| JS    |       5122 |     278 |  1.193 | 14.791 | 39.752 |   2900 |   352.9 |
| AOT   |        337 |     401 |  0.842 | 10.342 | 25.633 |   2140 |   166.6 |
| AOT   |        537 |     290 |  1.141 | 15.357 | 33.268 |   2610 |   146.5 |
| JS    |       1353 |     958 |  0.549 |  2.938 | 10.516 |   2010 |   450.6 |

All four launches matched the first JS catalog of 262 full tool definitions after sorting by
name. Result content matched after normalizing ISO timestamps. Each server accepted a file
read on a named pipe, received SIGTERM while that read was outstanding, returned the marker
written 150 ms later and exited with status 0. Subsequent launches reused the same port.

This checks short drains and fresh connections. It does not measure timeout handling, reconnect
of an existing client, sustained parallel demand, OAuth, database-backed calls, writes or Linux.
Host load and cache state were uncontrolled. The first JS run overlapped local validation.
