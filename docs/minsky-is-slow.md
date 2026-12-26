# Minsky is slow on a Mac

## Compare the service with a normal shell

Run the same read-only command through Minsky and in a normal Terminal shell on the Mac, minutes
apart. Use the same checkout, arguments, tool version and inputs. Avoid running the two copies at
the same time. For a slow commit or another command that changes state, time a read-only step
that was slow, such as a check from its log. Use a command that does enough work to show the
delay. The example below scans the test sources for placeholder tests.

Through Minsky, pass this to `session_exec`. Replace the workspace ID with the one for the
affected checkout.

```json
{
  "sessionId": "<workspace-id>",
  "command": "/usr/bin/time -p bun run lint:tests"
}
```

In a normal Terminal shell, use the path to that same checkout:

```sh
cd '/path/to/the/same/checkout'
/usr/bin/time -p bun run lint:tests
```

Compare the `real` times and record the exit status, any timeout, and when each copy ran. If the
service times out, keep the result as a lower bound. Check the Bun version and executable path in
both contexts with `bun --version` and `command -v bun` if there could be a difference. When cache
warm-up or changing load could explain the gap, repeat the read-only pair in reverse order.

## Read the result

- If one run is much slower, investigate the difference. If the service is slower, check its
  launch priority and compare the other resource limits below.
- Conclude “the Mac is busy” only if both runs reproduce the slowdown on the affected step, take
  about the same time, and Activity Monitor or `uptime` shows sustained load during both. Check
  shared limits if the host metrics leave the slowdown unexplained.
- If both runs are fast, record that the slowdown did not reproduce and repeat the affected
  read-only step under the original conditions.
- File a task for every large unexplained timing gap, even when both runs finish and the timeout
  stays the same. Record the timings, any timeouts, and which checks you made. Keep the task open
  until the gap is explained. Raising a timeout is a workaround. File the task first.

On December 22, 2026, the same type check took **2.3 s** in a worker shell and **98 s** through
the server, minutes apart at a load of about **105**. The service took about **43×** as long. Had
the service run stopped at its 60 s limit, that still would have put it at over **26×** the shell
time. The comparison leads to the priority check even on a busy machine.

## When a Codex read looks stuck

Record when the caller requests the read and when it receives the result. In the Codex
transcript, match the tool's `item_completed` event and compare `started_at_ms` and
`completed_at_ms` with those times on the same clock. A long gap before the item starts
can come from a terminal wait. The item duration alone cannot tell you how long the
server spent on the request. Measure the child with the paired check above.

In a controlled run, one terminal slept for five seconds while a supervisor requested
an independent read. These are the intervals in milliseconds. The shell ran for five
seconds in both cases. Reversing the order gave the same pattern.

| Terminal behavior  | Before tool start | In the tool | Until return | Total |
| ------------------ | ----------------: | ----------: | -----------: | ----: |
| Wait for the shell |             4,953 |         354 |           63 | 5,370 |
| Yield after 250 ms |               177 |         367 |           73 |   617 |

Most of the difference was before the tool started. When independent work is ready,
let `exec_command` yield early. Keep the process handle and the claim on the work.
If the deadline allows, do the independent work **before** polling for output. Then
return to `write_stdin` and collect the actual exit status. An empty poll can delay
other tools. In two checks, requests for 1.5 and 8.5 seconds occupied 5.001 and
8.502 seconds respectively. Longer waits are useful when nothing else is ready.
Keep the original command deadline and remote polling limits.

A turn can end while a command is running or queued. Check the current owner,
workers and queued messages before contacting the supervisor. A scheduled status
reply alone does not show that work resumed. Neither a turn ending nor a caller
timeout releases the original attempt. Collect any surviving process through its
original handle and verify the outcome at the destination.
**Do not relaunch pending or unreconciled work.** Keep existing holds in force.

## Check launch priority

Find the service and any child doing the slow work while the command is running. The first
command shows parent IDs without printing process arguments. Substitute the two numeric IDs
from that listing to print their CPU scheduling priorities.

```sh
ps -axo pid,ppid,pri,comm
ps -o pid,ppid,pri,comm -p '<service-pid>,<child-pid>'
```

On December 22, the menu bar app, its services and their commands ran at priority **20**. Normal
work on the same Mac registered **31–47**. Checking the login entry showed that it omitted
`ProcessType`, so macOS was also throttling the CPU and I/O of work launched through the service.
After the launch correction, the same check through the server took **2.5–2.7 s** at a load of
**79**, within the **75–105** range observed before the correction. Compare priorities on the same
host under the same conditions.

For a user launch job, find the matching label with `launchctl list`. Read only the spawn type
from the loaded job, since the rest of `launchctl print` can expose its environment. Replace the
label and plist path with those for the service's actual launcher. Check the parent launcher if
the service is its child.

```sh
label='<job-label>'
plist="$HOME/Library/LaunchAgents/<launcher>.plist"
launchctl print "gui/$(id -u)/$label" | grep -E '^[[:space:]]*spawn type ='
/usr/libexec/PlistBuddy -c 'Print :ProcessType' "$plist"
```

Omitting `ProcessType` or setting it to `Standard` gives launchd's default limits. On the affected
Mac the default spawn type was `daemon`. An `Interactive` job uses the resource limits of a
normally launched app. `Adaptive` can move between background and interactive depending on
activity. The loaded job and the plist describe different things and can disagree until a
reload. [Apple's launchd.plist manual](https://github.com/apple-oss-distributions/launchd/blob/main/man/launchd.plist.5)

## Check other limits

- Check **open files** with `ulimit -Sn` and `ulimit -Hn` in both contexts and
  `launchctl limit maxfiles` for the launchd defaults. A runtime can raise its own limit. Count the
  service's open descriptors with `lsof -p '<service-pid>' -F f | grep -c '^f[0-9]'`.
- Check **process limits** with `ulimit -Su` and `ulimit -Hu` in both contexts.
  Compare with `launchctl limit maxproc` and `sysctl kern.maxproc kern.maxprocperuid` on the host.
  `ps -axo pid= | wc -l` counts host processes.
- Check **memory pressure** in Activity Monitor and compare the service's memory use with its
  own ceiling. A service can exit at its ceiling with host memory still available.
  [Minsky MCP memory ceilings](./mcp-memory-forensics.md)
- Check **disk I/O** in Activity Monitor's Disk tab during each run. Read the launcher's policy
  with `/usr/libexec/PlistBuddy -c 'Print :LowPriorityIO' "$plist"`. A missing key still leaves
  the limits imposed by `ProcessType`.
  [Apple's launchd.plist manual](https://github.com/apple-oss-distributions/launchd/blob/main/man/launchd.plist.5)
- Check **App Nap** in Activity Monitor's Energy tab. Read the app's App Nap column during the
  slowdown. [Apple's Activity Monitor guide](https://support.apple.com/en-euro/guide/activity-monitor/actmntr43697/mac)
- Check **sleep and power** with `pmset -g log | grep -E 'Entering Sleep|Wake from'` and compare
  timestamps with the gap. Use `pmset -g` for the active power settings and `pmset -g assertions`
  to see whether anything is keeping the Mac awake.
- Check **Docker limits** in the intended context, confirmed with `docker context show`.
  Use `docker info --format '{{.NCPU}} CPUs, {{.MemTotal}} bytes RAM'` for the engine's capacity and
  `docker stats --no-stream <container>` for container usage and its memory limit. Check Docker
  Desktop's Resources settings for the shared VM limits.
  [Docker Desktop settings](https://docs.docker.com/desktop/settings-and-maintenance/settings/)
- Check **launchd job limits** with `/usr/libexec/PlistBuddy -c 'Print :SoftResourceLimits' "$plist"`
  and the same command for `HardResourceLimits`. Check `ExitTimeOut` for a slowdown around
  shutdown, and `LegacyTimers` and `ProcessType` when timer delays are the symptom. Use
  `man launchd.plist` for defaults on that Mac.
