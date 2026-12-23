# Native service images on Linux ARM64

On 2026-12-22 UTC we tested the standalone MCP and Reviewer targets in
[the native Dockerfile](../docker/aot.Dockerfile) locally on Linux arm64 against
the matching default JavaScript images. See [native service images](native-service-images.md)
for build commands, runtime contracts and rollback.

## Method

- Revision `a7dda5b2c99c8027c42cb17eea7f7e2a9707abcd`, clean tree. All four images built
  from both default Dockerfiles and the `mcp-native` (with
  `BUILD_COMMIT`) and `reviewer-native` targets using `--platform linux/arm64`. The digest-pinned Bun 1.5.0 base was already
  local.
- Docker Desktop ran a Linux arm64 VM on Apple silicon with 16 CPUs and about 31 GiB.
- Each service ran on a fresh internal Docker network with disposable credentials and a fresh
  `pgvector/pgvector:pg17` database (CI uses pg16).
- The CI recipe (`scripts/ci/smoke-service-images.sh` and `probe-service-image.ts`) was reused
  unchanged in behavior. A private copy added RSS sampling, SIGTERM timing, extra
  authentication checks and three repeats of the JS, native, JS-rollback sequence. The copy
  used a Perl wall clock for `ready_ms` because the host is macOS, so those figures include
  Docker VM round trips.

To repeat the functional checks on a Linux ARM64 runner with the CI database image,
build the native targets as described in the [image guide](native-service-images.md)
and run these commands from the repository root. Each script invocation runs one
cycle. To reproduce the measurement sequence, repeat the three probe calls inside
the script for three cycles total before cleanup, keeping the migration step outside the loop.

```sh
docker build --platform linux/arm64 -t minsky-mcp:js .
docker build --platform linux/arm64 -f services/reviewer/Dockerfile -t minsky-reviewer:js .
bash scripts/ci/smoke-service-images.sh mcp minsky-mcp:js minsky-mcp:native
bash scripts/ci/smoke-service-images.sh reviewer minsky-reviewer:js minsky-reviewer:native
```

## Images

| Image           | Platform    | Size (bytes) | Layers | Build |
| --------------- | ----------- | ------------ | ------ | ----- |
| MCP JS          | linux/arm64 | 911,920,742  | 26     | 176 s |
| MCP native      | linux/arm64 | 427,769,727  | 10     | 310 s |
| Reviewer JS     | linux/arm64 | 820,849,601  | 22     | 53 s  |
| Reviewer native | linux/arm64 | 353,143,333  | 12     | 131 s |

The Reviewer native build ran its provider file-helper probe without credentials and passed.

## Results

Each row shows three starts. Readiness is the median and range from `docker start` to
the first ready marker from the probe. For each pass, sample `VmRSS` in the service
process’s `/proc/<pid>/status` after the authentication checks and before shutdown.
Divide the reported KiB by 1024. The table gives median RSS and the shutdown time range.
The separate Reviewer migration start is excluded.

| Service and variant  | Ready ms         | RSS of service process | SIGTERM                                          |
| -------------------- | ---------------- | ---------------------- | ------------------------------------------------ |
| MCP JS               | 1815 (1687-5198) | 248.3 MiB              | exit 0 only via direct child signal, 12.6-16.8 s |
| MCP native           | 2786 (2690-3899) | 126.1 MiB              | exit 0 on PID 1, 1.3-11.5 s                      |
| MCP JS rollback      | 2735 (2223-5341) | 249.5 MiB              | exit 0 via child signal, 12.8-19.3 s             |
| Reviewer JS          | 368 (364-544)    | 123.0 MiB              | exit 0 on PID 1, 0.12-0.26 s                     |
| Reviewer native      | 187 (129-198)    | 65.1 MiB               | exit 0 on PID 1, 0.12-0.41 s                     |
| Reviewer JS rollback | 651 (380-1222)   | 120.7 MiB              | exit 0 on PID 1, 0.14-0.23 s                     |

Native MCP used 49% less resident memory than the initial JS control. Its median
readiness was 971 ms slower than that control and 51 ms slower than JS rollback.
Reviewer used 47% less resident memory and reached readiness 181 ms sooner than the
initial JS control. The host ran other containers and MCP timings overlapped.
These samples do not establish a production latency or throughput advantage.

The JS MCP shutdown times include the ten-second wait before signaling the child.

## Behavior checks

- **MCP authentication:** anonymous, missing and wrong-bearer initialize requests returned 401 on
  both variants. `/health` answered 200 without credentials.
- **MCP tool use:** an authenticated client listed 262 tools and ran `tasks_list` on both
  variants.
- **MCP migration:** the native CLI bootstrapped the fresh database (127 applied, 0 pending on a
  following dry run) in 0.8 s.
- **Reviewer signatures:** an invalid signature returned 401, a signed ping 200, and an unsigned
  webhook 400, on both variants.
- **Reviewer merge fixture:** a signed merged pull request event marked the seeded task `DONE`
  and removed its workspace row on every start, after the trigger confirmed `MERGED` came first.
- **Reviewer migration:** the native image applied its embedded journal at startup (12 ledger
  rows), then JS and native both ran with `MINSKY_REVIEWER_MIGRATIONS=verify`. A no-credentials
  start failed with a source location.
- **Rollback:** JS after native used the same database with no schema change and passed the same
  probes.

## Limitations

- One Docker Desktop VM and one database version. Not a native arm64 Linux host, and not
  Kubernetes.
- Single-start functional checks. No sustained load, in-flight work, live GitHub, live model
  provider or Claude CLI.
- `tasks_list` ran against an empty tasks table. Tool calls needing project code or checkout
  scripts remain subject to the native CLI limitations.
- The JS MCP shell command did not exit within ten seconds after SIGTERM to PID 1; rolling back needs the direct child
  signal or a command that execs Bun.
- `ready_ms` includes probe launch and clock-sampling overhead.

## Cleanup

All containers, the internal networks and the four images were removed by label or tag. No
global pruning, shared service, real credential or published port was used.
