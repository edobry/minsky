//! Native Reviewer and Ops have a bounded TERM contract. Keep the child in
//! its registry entry so there is exactly one owner, even during Quit.
use super::{
    entry_is_ours, kill_group_force, kill_pid, kill_pid_force, pid_on_port, take_spawned, Cause,
    DaemonId, Effect, SpawnedPgids, Sup, PORT_RELEASE_GRACE_MS,
};
use std::process::Command;
use std::time::{Duration, Instant};

enum Target {
    Owned(u32),
    Adopted(u32, Vec<u8>),
}

pub(super) struct Drain {
    target: Target,
    until: Instant,
    forced: bool,
    pub(super) next: Effect,
    pub(super) cause: Cause,
}

#[derive(Debug, PartialEq)]
enum Progress {
    Waiting,
    Exited(Option<i32>),
    Refused,
}

// ps etime is rounded and changes between polls. Compare a stable birth
// timestamp instead, and only authorize a signal with a matching listener.
fn started(pid: u32) -> Option<Vec<u8>> {
    let out = Command::new("/bin/ps")
        .env("LC_ALL", "C")
        .args(["-o", "lstart=", "-p", &pid.to_string()])
        .output()
        .ok()?;
    (out.status.success() && !out.stdout.is_empty()).then_some(out.stdout)
}

fn listener(port: u16, path: &str) -> Option<(u32, Vec<u8>)> {
    let pid = pid_on_port(port, path).filter(|pid| *pid > 1)?;
    Some((pid, started(pid)?))
}

pub(super) async fn begin(
    sup: &Sup,
    next: Effect,
    path: &str,
    client: &reqwest::Client,
) -> Option<Drain> {
    let budget = match sup.id {
        // Reviewer drains for 280s by default. Ops retains its 90s cancellable
        // preflight because an adopted or default native Ops drains for only 5s.
        DaemonId::Reviewer => 300,
        DaemonId::Ops => 100,
        _ => return None,
    };
    let target = if let Some(child) = &sup.daemon.child {
        // An unreaped child reserves its PID. Signal just that process:
        // local-start.ts forwards TERM to the server and waits for it.
        kill_pid(child.id());
        Target::Owned(child.id())
    } else {
        if sup.db.blocks_adoption() {
            return None;
        }
        let port = sup.daemon.port;
        let owner = listener(port, path)?;
        if !entry_is_ours(client, sup).await || listener(port, path).as_ref() != Some(&owner) {
            return None;
        }
        kill_pid(owner.0);
        Target::Adopted(owner.0, owner.1)
    };
    Some(Drain::new(
        target,
        next,
        sup.cause,
        Duration::from_secs(budget),
    ))
}

// Signal zero probes existence without interrupting work. A negative PID
// addresses a process group. EPERM and unknown errors prove no exit.
fn gone(pid: libc::pid_t) -> bool {
    // SAFETY: kill takes only integers and signal zero sends no signal.
    unsafe {
        libc::kill(pid, 0) == -1
            && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
    }
}

/// Only a confirmed exit releases the registry entry to the watchdog or Quit.
pub(super) fn advance(
    sup: &mut Sup,
    spawned: &SpawnedPgids,
    path: &str,
) -> Option<(Drain, Option<i32>)> {
    let mut drain = sup.drain.take()?;
    let forced = drain.forced;
    match drain.poll(sup, spawned, path) {
        Progress::Exited(code) => {
            sup.stop_failed = false;
            return Some((drain, code));
        }
        Progress::Refused => sup.stop_failed = true,
        Progress::Waiting if !forced && drain.forced => {
            tray_warn!(
                "{} exceeded the drain deadline, requested forced termination",
                sup.id.slug()
            );
        }
        Progress::Waiting => {}
    }
    sup.drain = Some(drain);
    None
}

impl Drain {
    fn new(target: Target, next: Effect, cause: Cause, budget: Duration) -> Self {
        Self {
            target,
            next,
            cause,
            until: Instant::now() + budget,
            forced: false,
        }
    }

    fn poll(&mut self, sup: &mut Sup, spawned: &SpawnedPgids, path: &str) -> Progress {
        let now = Instant::now();
        let expired = now >= self.until;
        match &self.target {
            Target::Owned(pid) => {
                let Some(child) = sup.daemon.child.as_mut().filter(|c| c.id() == *pid) else {
                    return Progress::Refused;
                };
                // Child caches its status after reaping. Retain that handle
                // and the group registration while any descendant remains.
                let leader = *pid as libc::pid_t;
                let reaped = match child.try_wait() {
                    Ok(Some(status)) if gone(-leader) => {
                        sup.daemon.child = None;
                        take_spawned(spawned, sup.id.slug());
                        return Progress::Exited(status.code());
                    }
                    Ok(status) => status.is_some(),
                    Err(_) => return Progress::Refused,
                };
                if !expired {
                    return Progress::Waiting;
                }
                // If the PID was reused after reap, we no longer know whose
                // group it is. Fail closed rather than signalling it.
                if self.forced || (reaped && !gone(leader)) {
                    return Progress::Refused;
                }
                if spawned
                    .lock()
                    .is_ok_and(|g| g.contains(&(sup.id.slug(), *pid)))
                {
                    kill_group_force(*pid);
                }
                if !reaped {
                    let _ = child.kill();
                }
            }
            Target::Adopted(pid, stamp) => {
                let port = sup.daemon.port;
                if gone(*pid as libc::pid_t) {
                    return Progress::Exited(None);
                }
                if !expired {
                    return Progress::Waiting;
                }
                if self.forced
                    || !listener(port, path).is_some_and(|(p, s)| p == *pid && s == *stamp)
                {
                    return Progress::Refused;
                }
                kill_pid_force(*pid);
            }
        }
        self.forced = true;
        self.until = now + Duration::from_millis(PORT_RELEASE_GRACE_MS);
        Progress::Waiting
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::supervisor::{
        build_registry, drive_supervisor, record_spawned, DaemonId, Ownership, SupervisorCmd,
        SupervisorEvent,
    };
    use std::io::{BufRead, BufReader};
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};

    fn fixture(id: DaemonId) -> Sup {
        let mut entry = build_registry(Ownership::NATIVE)
            .into_iter()
            .find(|s| s.id == id)
            .unwrap();
        entry.daemon.port = 0;
        entry
    }

    #[tokio::test]
    async fn cancellable_wait_and_committed_stop_have_different_start_semantics() {
        use SupervisorCmd::*;
        let id = DaemonId::Reviewer;
        let mut entries = [fixture(id), fixture(DaemonId::Mcp)];
        let mut commands = [
            Stop(id),
            Start(id),
            IdleGateCleared(id, 1),
            Stop(id),
            IdleGateCleared(id, 3),
            Start(id),
            OperatorRestart(id),
            Stop(id),
            Start(id),
            IdleGateCleared(id, 3),
        ]
        .into_iter();
        let mut effects = Vec::new();
        let mut polls = 0;
        drive_supervisor(
            &mut entries,
            async || {
                if let Some(cmd) = commands.next() {
                    return SupervisorEvent::Command(cmd);
                }
                polls += 1;
                if polls == 1 {
                    SupervisorEvent::Poll
                } else if polls == 2 {
                    SupervisorEvent::Drain
                } else {
                    SupervisorEvent::Command(Shutdown)
                }
            },
            |sup, op| {
                sup.idle_gate.request(op);
                true
            },
            async |effect, sup| {
                effects.push((sup.id, effect));
                if effect == Effect::Stop {
                    sup.drain = Some(Drain::new(
                        Target::Owned(42),
                        effect,
                        sup.cause,
                        Duration::from_secs(1),
                    ));
                }
                if effect == Effect::Drain {
                    assert_eq!(sup.drain.take().unwrap().next, Effect::BringUp);
                }
            },
        )
        .await;
        // The pre-TERM Start cancels in place. Boot is the only initial
        // bring-up, even if the listener is briefly unbound at cancellation.
        assert_eq!(
            effects
                .iter()
                .filter(|(who, e)| *who == id && *e == Effect::BringUp)
                .count(),
            1
        );
        assert_eq!(
            effects
                .iter()
                .filter(|(who, e)| *who == id && *e == Effect::Stop)
                .count(),
            1
        );
        assert_eq!(
            effects.iter().filter(|(_, e)| *e == Effect::Drain).count(),
            1
        );
        assert!(!effects.contains(&(id, Effect::Poll)));
        assert!(effects.contains(&(DaemonId::Mcp, Effect::Poll)));
        assert!(!entries[0].held_stopped);
    }

    #[tokio::test]
    async fn quit_supersedes_a_restart_and_finishes_the_existing_drain_once() {
        use SupervisorCmd::*;
        let id = DaemonId::Ops;
        let mut entries = [fixture(id)];
        let mut commands = [OperatorRestart(id), IdleGateCleared(id, 1), Shutdown].into_iter();
        let mut seen = Vec::new();
        drive_supervisor(
            &mut entries,
            async || SupervisorEvent::Command(commands.next().unwrap()),
            |sup, op| {
                sup.idle_gate.request(op);
                true
            },
            async |effect, sup| {
                seen.push(effect);
                if effect == Effect::OperatorRestart {
                    sup.drain = Some(Drain::new(
                        Target::Owned(42),
                        effect,
                        sup.cause,
                        Duration::from_secs(1),
                    ));
                }
                if effect == Effect::Drain {
                    assert_eq!(sup.drain.take().unwrap().next, Effect::Shutdown);
                }
            },
        )
        .await;
        assert_eq!(
            seen,
            [Effect::BringUp, Effect::OperatorRestart, Effect::Drain]
        );
    }

    #[tokio::test]
    async fn ops_stays_alive_until_deadline_and_only_its_own_group_can_be_escalated() {
        let mut sup = fixture(DaemonId::Ops);
        let mut worker=Command::new("/usr/bin/python3")
            .env_clear().process_group(0).args(["-I","-B","-u","-c",
                "import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); print('ready'); time.sleep(5)"])
            .stdout(Stdio::piped()).spawn().unwrap();
        let mut ready = String::new();
        BufReader::new(worker.stdout.take().unwrap())
            .read_line(&mut ready)
            .unwrap();
        assert_eq!(ready.trim(), "ready");
        let spawned = SpawnedPgids::default();
        let pid = worker.id();
        record_spawned(&spawned, sup.id.slug(), pid);
        sup.daemon.child = Some(worker);
        let mut stale = Drain::new(
            Target::Owned(pid + 1),
            Effect::Stop,
            Cause::OperatorStop,
            Duration::ZERO,
        );
        assert_eq!(stale.poll(&mut sup, &spawned, ""), Progress::Refused);
        let start = Instant::now();
        let mut drain = begin(&sup, Effect::Stop, "", &reqwest::Client::new())
            .await
            .unwrap();
        assert!(drain.until >= start + Duration::from_secs(100));
        assert_eq!(drain.poll(&mut sup, &spawned, ""), Progress::Waiting);
        assert!(!drain.forced);
        drain.until = Instant::now();
        assert_eq!(drain.poll(&mut sup, &spawned, ""), Progress::Waiting);
        assert!(drain.forced);
        let result = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                tokio::time::sleep(Duration::from_millis(15)).await;
                let result = drain.poll(&mut sup, &spawned, "");
                if result != Progress::Waiting {
                    break result;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(result, Progress::Exited(None));
        assert!(spawned.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn adopted_target_requires_a_fresh_identity_and_the_same_listener_at_escalation() {
        let mut sup = fixture(DaemonId::Ops);
        let mut worker=Command::new("/usr/bin/python3").env_clear()
            .args(["-I","-B","-u","-c",r#"
import socket,signal
s=socket.socket()
s.bind(("127.0.0.1",0))
s.listen()
s.settimeout(5)
print(s.getsockname()[1])
signal.signal(signal.SIGTERM, lambda *args: print("term"))
for identity in ["unrelated","minsky-ops"]:
    conn,_=s.accept()
    with conn:
        conn.recv(8192)
        conn.sendall(b'HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n\r\n{"service":"'+identity.encode()+b'"}')
s.accept()
"#]).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().unwrap();
        let mut lines = BufReader::new(worker.stdout.take().unwrap()).lines();
        sup.daemon.port = lines.next().unwrap().unwrap().parse().unwrap();
        let path = "/usr/sbin:/usr/bin:/bin";
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(2))
            .build()
            .unwrap();
        assert!(begin(&sup, Effect::Stop, path, &client).await.is_none());
        let mut drain = begin(&sup, Effect::Stop, path, &client).await.unwrap();
        assert_eq!(lines.next().unwrap().unwrap(), "term");
        // Simulate the same numeric pid from a different process generation.
        let Target::Adopted(_, started) = &mut drain.target else {
            panic!("expected adoption")
        };
        started.clear();
        drain.until = Instant::now();
        assert_eq!(
            drain.poll(&mut sup, &SpawnedPgids::default(), path),
            Progress::Refused
        );
        assert!(worker.try_wait().unwrap().is_none());
        worker.kill().unwrap();
        worker.wait().unwrap();
    }

    #[tokio::test]
    async fn failed_observation_holds_start_restart_and_quit_until_confirmation() {
        use SupervisorCmd::*;
        let id = DaemonId::Ops;
        let mut entries = [fixture(id)];
        let mut events = [
            SupervisorEvent::Command(Stop(id)),
            SupervisorEvent::Command(IdleGateCleared(id, 1)),
            SupervisorEvent::Drain,
            SupervisorEvent::Command(Start(id)),
            SupervisorEvent::Command(OperatorRestart(id)),
            SupervisorEvent::Command(Shutdown),
        ]
        .into_iter();
        let mut effects = Vec::new();
        let mut blocked = false;
        drive_supervisor(
            &mut entries,
            async || events.next().unwrap(),
            |sup, op| {
                sup.idle_gate.request(op);
                true
            },
            async |effect, sup| {
                effects.push(effect);
                match effect {
                    Effect::Stop => {
                        sup.drain = Some(Drain::new(
                            Target::Owned(42),
                            effect,
                            sup.cause,
                            Duration::ZERO,
                        ))
                    }
                    Effect::Drain if !blocked => {
                        assert!(advance(sup, &SpawnedPgids::default(), "").is_none());
                        assert!(sup.stop_failed);
                        assert!(sup.drain.is_some());
                        blocked = true;
                    }
                    Effect::Drain => {
                        // Only a later confirmation lets the supervisor return.
                        assert_eq!(sup.drain.take().unwrap().next, Effect::Shutdown);
                    }
                    _ => {}
                }
            },
        )
        .await;
        assert_eq!(
            effects,
            [Effect::BringUp, Effect::Stop, Effect::Drain, Effect::Drain]
        );
    }

    #[tokio::test]
    async fn a_reaped_leader_keeps_its_group_until_the_last_worker_exits() {
        let mut sup = fixture(DaemonId::Reviewer);
        let mut wrapper = Command::new("/usr/bin/python3")
            .env_clear()
            .process_group(0)
            .args([
                "-I",
                "-B",
                "-u",
                "-c",
                r#"
import os, signal, time
if os.fork() == 0:
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    print("ready")
time.sleep(8)
"#,
            ])
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut ready = String::new();
        BufReader::new(wrapper.stdout.take().unwrap())
            .read_line(&mut ready)
            .unwrap();
        assert_eq!(ready.trim(), "ready");
        let spawned = SpawnedPgids::default();
        let pid = wrapper.id();
        record_spawned(&spawned, sup.id.slug(), pid);
        sup.daemon.child = Some(wrapper);
        let mut drain = begin(&sup, Effect::OperatorRestart, "", &reqwest::Client::new())
            .await
            .unwrap();
        // The leader dies without forwarding TERM. Its worker has no socket.
        sup.daemon.child.as_mut().unwrap().wait().unwrap();
        assert_eq!(drain.poll(&mut sup, &spawned, ""), Progress::Waiting);
        assert!(!drain.forced);
        assert_eq!(spawned.lock().unwrap().as_slice(), &[(sup.id.slug(), pid)]);
        drain.until = Instant::now();
        assert_eq!(drain.poll(&mut sup, &spawned, ""), Progress::Waiting);
        assert!(drain.forced);
        tokio::time::timeout(Duration::from_secs(3), async {
            while drain.poll(&mut sup, &spawned, "") != Progress::Exited(None) {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        assert!(spawned.lock().unwrap().is_empty());
        assert!(sup.daemon.child.is_none());
    }

    #[tokio::test]
    async fn term_reaches_only_the_wrapper_and_the_wrapper_can_finish_its_child() {
        let mut sup = fixture(DaemonId::Reviewer);
        // Deliberately mirror local-start.ts: if a group signal goes out,
        // the inner process receives a second TERM and reports failure.
        let mut wrapper = Command::new("/usr/bin/python3")
            .env_clear()
            .process_group(0)
            .args([
                "-I",
                "-B",
                "-u",
                "-c",
                r#"
import os, signal, time
read, write = os.pipe()
pid = os.fork()
if pid == 0:
    signals = []
    signal.signal(signal.SIGTERM, lambda *args: signals.append(1))
    os.write(write, b"1")
    until=time.monotonic()+4
    while not signals and time.monotonic()<until: time.sleep(.01)
    time.sleep(.15)
    os._exit(0 if len(signals)==1 else 2)
signal.signal(signal.SIGTERM, lambda *args: (time.sleep(.04), os.kill(pid, signal.SIGTERM)))
os.read(read,1)
print("ready")
_, status = os.waitpid(pid,0)
os._exit(os.waitstatus_to_exitcode(status))
"#,
            ])
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut ready = String::new();
        BufReader::new(wrapper.stdout.take().unwrap())
            .read_line(&mut ready)
            .unwrap();
        assert_eq!(ready.trim(), "ready");
        let spawned = SpawnedPgids::default();
        record_spawned(&spawned, sup.id.slug(), wrapper.id());
        sup.daemon.child = Some(wrapper);
        let start = Instant::now();
        let mut d = begin(&sup, Effect::Stop, "", &reqwest::Client::new())
            .await
            .unwrap();
        assert!(d.until >= start + Duration::from_secs(300));
        assert_eq!(d.poll(&mut sup, &spawned, ""), Progress::Waiting);
        let outcome = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let done @ Progress::Exited(_) = d.poll(&mut sup, &spawned, "") {
                    break done;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(outcome, Progress::Exited(Some(0)));
        assert!(spawned.lock().unwrap().is_empty());
        assert!(sup.daemon.child.is_none());
    }
}
