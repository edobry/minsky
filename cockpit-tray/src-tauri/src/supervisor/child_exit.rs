//! What one health poll concludes about an entry's own child (mt#5939).
//!
//! A health answer and the child's exit are seen at two different moments, and
//! an answer that is older than the exit says nothing about who serves now. On
//! 2026-12-22 the reviewer answered one last check, exited to load new code, and
//! its own answer made it look like a second reviewer. Nothing started it again
//! for six minutes. So an exit is settled only by what answers after it.
use super::{
    classify_exit, daemon_core, entry_is_ours, lifecycle_verdict, poll_can_claim, port_in_use,
    take_spawned, DaemonId, ExitClass, Lifecycle, SpawnedPgids, Sup, Verdict, PORT_RELEASE_POLL_MS,
};
use std::net::Ipv4Addr;
use std::time::{Duration, Instant};

/// What a poll found, before the tray does anything about it.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum PollStep {
    /// Our service answers, from our running child or from a process we adopted.
    Serving,
    /// Our child runs but does not serve: still booting, or hung.
    NotServing,
    /// Nothing of ours answers and there is no child of ours.
    NoChild,
    /// Our child ended while the operator's Stop holds. Nothing to restore.
    StoppedOnPurpose(Option<i32>),
    /// Our child ended with this code, and what that exit meant.
    Exited(Option<i32>, ExitClass),
}

/// Settle one poll: whether our service is being served, and by whom.
///
/// `probe` is this poll's health answer, taken before the child is looked at.
/// It counts only while the child has not ended. Once it has, the exit is
/// classified from a new answer ([`served_by_another`], which `grace` is for).
///
/// A child that ended is dealt with even when that new answer is a good one: an
/// entry that kept the dead child would stop and quit that, and leave the
/// process that really serves running (mt#3815).
pub(super) async fn poll_step(
    client: &reqwest::Client,
    sup: &mut Sup,
    spawned: &SpawnedPgids,
    path: &str,
    probe: &daemon_core::HealthProbe,
    before: Option<u32>,
    grace: Duration,
) -> PollStep {
    let ours = poll_can_claim(
        sup,
        probe.is_ours(sup.daemon.expected_service),
        before,
        path,
    );
    let (child, code) = match sup.daemon.child.as_mut().map(|c| (c.id(), c.try_wait())) {
        Some((pid, Ok(Some(status)))) => (pid, status.code()),
        _ if ours => return PollStep::Serving,
        Some((_, Ok(None))) => return PollStep::NotServing,
        Some((_, Err(_))) | None => return PollStep::NoChild,
    };
    // Our child is gone; forget it and its process group before deciding what
    // its exit MEANT.
    sup.daemon.child = None;
    let _ = take_spawned(spawned, sup.id.slug());
    if lifecycle_verdict(Lifecycle::ChildExit, sup) == Verdict::Ignore {
        return PollStep::StoppedOnPurpose(code);
    }
    // The discriminator (mt#3814): ask again rather than match a log line. An
    // exit-0 that lost a benign bind race leaves an incumbent of ours serving;
    // an exit-0 self-termination leaves nothing.
    let incumbent = served_by_another(client, sup, child, path, grace).await;
    // Take the ceiling flag: it describes THIS child's death and must not
    // survive into the next one's classification.
    let killed_for_ceiling = std::mem::take(&mut sup.daemon.killed_for_ceiling);
    let held = port_held(sup.id, sup.daemon.port);
    let class = classify_exit(code, incumbent, held, killed_for_ceiling);
    PollStep::Exited(code, class)
}

/// Whether a process other than `child`, which has ended and been reaped, now
/// serves this entry's port as our service.
///
/// The answer has to come after the exit, and the process behind it is looked
/// up. One in the child's own process group is something the child left behind
/// (the reviewer's server runs under a wrapper), most likely on its way out, so
/// it gets `grace` to leave. One that is still answering after that is
/// serving, and starting a second one against its port would only fail.
///
/// The same applies when the lookup names nobody: a process that has been
/// reaped holds no socket, so the answer cannot have been the child's.
async fn served_by_another(
    client: &reqwest::Client,
    sup: &Sup,
    child: u32,
    path: &str,
    grace: Duration,
) -> bool {
    let deadline = Instant::now() + grace;
    loop {
        let answers = entry_is_ours(client, sup).await;
        if answers {
            let holder = daemon_core::serving_pid(sup.daemon.port, path);
            if holder.is_some_and(|pid| runs_outside_group(pid, child)) {
                return true;
            }
        } else if !port_held(sup.id, sup.daemon.port) {
            return false;
        }
        if Instant::now() >= deadline {
            return answers;
        }
        tokio::time::sleep(Duration::from_millis(PORT_RELEASE_POLL_MS)).await;
    }
}

/// Whether `pid` is a running process outside the group `leader` led. A group
/// keeps its number while it has members, also after the leader has gone.
///
/// A `pid` that ended after it was looked up is in no group (`getpgid` gives -1)
/// and is not running, so it is no second instance either.
fn runs_outside_group(pid: u32, leader: u32) -> bool {
    // SAFETY: getpgid queries a positive PID without sending a signal.
    let group = unsafe { libc::getpgid(pid as libc::pid_t) };
    group > 0 && group != leader as libc::pid_t
}

/// Whether this entry's daemon would find its port taken.
///
/// Asked with the address the daemon binds itself (ADR-014). The reviewer
/// listens on every interface, and macOS lets a loopback bind succeed beside
/// such a listener, so [`port_in_use`] alone calls the reviewer's port free
/// while a reviewer is serving on it.
pub(super) fn port_held(id: DaemonId, port: u16) -> bool {
    port_in_use(port)
        || (id == DaemonId::Reviewer && daemon_core::address_in_use(Ipv4Addr::UNSPECIFIED, port))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::supervisor::{
        build_registry, entry_mut, handle_child_exit, record_spawned, ChildExitEffect, DaemonId,
        Ownership,
    };
    use std::io::{BufRead, BufReader};
    use std::os::unix::process::CommandExt;
    use std::process::{Child, Command, Stdio};
    use std::time::{Duration, Instant};

    /// A stand-in for one of the tray's services. `mode` is what it does once it
    /// holds its port:
    /// - `serve`: answers until it is killed.
    /// - `once`: answers one health check, then exits 0.
    /// - `wrapper <answers>`: a worker serves and the wrapper exits 0 after the
    ///   first answer; the worker exits after that many answers in all.
    ///
    /// Whatever the mode, it exits 0 when another process already has the port,
    /// as a service does that finds a second one running.
    const FAKE_SERVICE: &str = r#"
import os, sys, threading
from http.server import BaseHTTPRequestHandler
from socketserver import TCPServer
service, host, port, mode = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4]
answers = threading.Semaphore(0)
class Health(BaseHTTPRequestHandler):
    def do_GET(self):
        body = ('{"service":"%s"}' % service).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
        self.wfile.flush()
        answers.release()
    def log_message(self, *args):
        pass
TCPServer.allow_reuse_address = True
try:
    server = TCPServer((host, port), Health)
except OSError:
    print("port taken", flush=True)
    os._exit(0)
if mode == "wrapper":
    read, write = os.pipe()
    if os.fork() != 0:
        server.socket.close()
        os.read(read, 1)
        os._exit(0)
print(server.server_address[1], flush=True)
if mode == "serve":
    server.serve_forever()
threading.Thread(target=server.serve_forever, daemon=True).start()
answers.acquire(timeout=30)
if mode == "wrapper":
    os.write(write, b"1")
    for _ in range(1, int(sys.argv[5])):
        answers.acquire(timeout=30)
os._exit(0)
"#;

    /// Long enough that no test ends by it on a slow machine.
    const LONG: Duration = Duration::from_secs(30);

    /// Kills the process group on drop, so a failed assertion leaves nothing
    /// running.
    struct Group(u32);
    impl Drop for Group {
        fn drop(&mut self) {
            daemon_core::kill_group_force(self.0);
        }
    }

    /// The first line the service prints: its port, or `port taken`.
    fn start(id: DaemonId, port: u16, mode: &[&str]) -> (Child, Group, String) {
        let (service, host) = match id {
            DaemonId::Cockpit => ("minsky-cockpit", "127.0.0.1"),
            DaemonId::Mcp => ("minsky-mcp", "127.0.0.1"),
            // The one service that listens on every interface.
            DaemonId::Reviewer => ("minsky-reviewer", "0.0.0.0"),
            DaemonId::Ops => ("minsky-ops", "127.0.0.1"),
        };
        let mut child = Command::new("/usr/bin/python3")
            .env_clear()
            .process_group(0)
            .args(["-I", "-B", "-u", "-c", FAKE_SERVICE, service, host])
            .arg(port.to_string())
            .args(mode)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let group = Group(child.id());
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        (child, group, line.trim().to_string())
    }

    fn entry(id: DaemonId, port: u16) -> Sup {
        let mut registry = build_registry(Ownership::NATIVE);
        entry_mut(&mut registry, id).unwrap().daemon.port = port;
        let index = registry.iter().position(|sup| sup.id == id).unwrap();
        registry.swap_remove(index)
    }

    fn own(sup: &mut Sup, spawned: &SpawnedPgids, child: Child) {
        record_spawned(spawned, sup.id.slug(), child.id());
        sup.daemon.child = Some(child);
    }

    fn client() -> reqwest::Client {
        reqwest::Client::builder()
            .no_proxy()
            .pool_max_idle_per_host(0)
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap()
    }

    async fn probe(client: &reqwest::Client, sup: &Sup) -> daemon_core::HealthProbe {
        daemon_core::probe_health(client, sup.daemon.port, sup.daemon.health_path).await
    }

    /// Wait for a process to end without collecting its exit status, which is
    /// the supervisor's to collect.
    fn wait_for_exit(pid: u32) {
        // SAFETY: `info` is a valid out-pointer and WNOWAIT leaves the child
        // waitable for its owner.
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        let waited = unsafe {
            libc::waitid(
                libc::P_PID,
                pid as libc::id_t,
                &mut info,
                libc::WEXITED | libc::WNOWAIT,
            )
        };
        assert_eq!(waited, 0, "waiting for pid {pid}");
    }

    /// What the tray was asked to do about an exit, by name.
    fn effects_of(sup: &mut Sup, class: ExitClass) -> Vec<&'static str> {
        let mut seen = Vec::new();
        handle_child_exit(sup, "", class, Instant::now(), |_, effect| {
            seen.push(match effect {
                ChildExitEffect::Adopted => "adopted",
                ChildExitEffect::Conflict => "conflict",
                ChildExitEffect::ClearUptime => "clear uptime",
                ChildExitEffect::Spawn => "spawn",
                ChildExitEffect::SetStatus(_) => "status",
            })
        });
        seen
    }

    /// The incident of 2026-12-22, for every service: the health answer is in,
    /// the process ends, and only then does the supervisor look at its child.
    #[tokio::test]
    async fn a_service_that_answers_once_and_exits_is_started_again() {
        let client = client();
        for id in DaemonId::ALL {
            let (child, _group, port) = start(id, 0, &["once"]);
            let port: u16 = port.parse().unwrap();
            let pid = child.id();
            let mut sup = entry(id, port);
            let spawned = SpawnedPgids::default();
            own(&mut sup, &spawned, child);

            let last_answer = probe(&client, &sup).await;
            assert!(last_answer.is_ours(sup.daemon.expected_service), "{id:?}");
            wait_for_exit(pid);

            let step = poll_step(&client, &mut sup, &spawned, "", &last_answer, None, LONG).await;
            assert_eq!(
                step,
                PollStep::Exited(Some(0), ExitClass::CleanStop),
                "{id:?}: the last answer came from the process that ended"
            );
            assert_eq!(
                effects_of(&mut sup, ExitClass::CleanStop),
                ["clear uptime", "spawn"],
                "{id:?}"
            );

            // The replacement holds the same port and is ours to supervise.
            let (child, _replacement, line) = start(id, port, &["serve"]);
            assert_eq!(line, port.to_string());
            let replacement = child.id();
            own(&mut sup, &spawned, child);
            let answer = probe(&client, &sup).await;
            assert_eq!(
                poll_step(&client, &mut sup, &spawned, "", &answer, None, LONG).await,
                PollStep::Serving
            );
            assert_eq!(sup.daemon.child.as_ref().unwrap().id(), replacement);
        }
    }

    /// mt#3815: a second instance that has the port is adopted, and nothing is
    /// started beside it. Once on loopback, once on every interface.
    #[tokio::test]
    async fn a_second_instance_that_won_the_port_is_adopted() {
        let client = client();
        for id in [DaemonId::Cockpit, DaemonId::Reviewer] {
            let (mut incumbent, _group, port) = start(id, 0, &["serve"]);
            let port: u16 = port.parse().unwrap();
            let mut sup = entry(id, port);
            let spawned = SpawnedPgids::default();
            let (child, _loser, line) = start(id, port, &["serve"]);
            assert_eq!(line, "port taken", "{id:?}");
            let loser = child.id();
            own(&mut sup, &spawned, child);
            assert_eq!(
                daemon_core::serving_pid(port, ""),
                Some(incumbent.id()),
                "{id:?}: the process behind the answer can be named"
            );
            wait_for_exit(loser);

            let answer = probe(&client, &sup).await;
            assert_eq!(
                poll_step(&client, &mut sup, &spawned, "", &answer, None, LONG).await,
                PollStep::Exited(Some(0), ExitClass::AdoptedIncumbent),
                "{id:?}"
            );
            assert_eq!(
                effects_of(&mut sup, ExitClass::AdoptedIncumbent),
                ["adopted"],
                "{id:?}"
            );
            assert!(sup.daemon.child.is_none());
            assert!(spawned.lock().unwrap().is_empty());

            // From here on it is an adopted process like any other.
            let answer = probe(&client, &sup).await;
            assert_eq!(
                poll_step(&client, &mut sup, &spawned, "", &answer, None, LONG).await,
                PollStep::Serving
            );
            assert!(incumbent.try_wait().unwrap().is_none(), "left running");
            incumbent.kill().unwrap();
            incumbent.wait().unwrap();
        }
    }

    /// The reviewer's server runs under a wrapper. When the wrapper ends first,
    /// the server that is still answering is the old one on its way out.
    #[tokio::test]
    async fn a_worker_the_child_left_behind_is_not_a_second_instance() {
        let client = client();
        let (child, _group, port) = start(DaemonId::Reviewer, 0, &["wrapper", "4"]);
        let mut sup = entry(DaemonId::Reviewer, port.parse().unwrap());
        let spawned = SpawnedPgids::default();
        let wrapper = child.id();
        own(&mut sup, &spawned, child);
        let answer = probe(&client, &sup).await;
        wait_for_exit(wrapper);
        // Not vacuous: the worker still answers after the wrapper has gone. It
        // has two answers left for `poll_step`, so it is there to be looked up
        // after the first of them.
        assert!(entry_is_ours(&client, &sup).await);

        assert_eq!(
            poll_step(&client, &mut sup, &spawned, "", &answer, None, LONG).await,
            PollStep::Exited(Some(0), ExitClass::CleanStop)
        );
    }

    /// A worker that goes on serving is adopted: its port cannot be had.
    #[tokio::test]
    async fn a_worker_that_goes_on_serving_is_adopted() {
        let client = client();
        let (child, _group, port) = start(DaemonId::Reviewer, 0, &["wrapper", "1000"]);
        let mut sup = entry(DaemonId::Reviewer, port.parse().unwrap());
        let spawned = SpawnedPgids::default();
        let wrapper = child.id();
        own(&mut sup, &spawned, child);
        let answer = probe(&client, &sup).await;
        wait_for_exit(wrapper);

        assert_eq!(
            poll_step(
                &client,
                &mut sup,
                &spawned,
                "",
                &answer,
                None,
                Duration::from_millis(300)
            )
            .await,
            PollStep::Exited(Some(0), ExitClass::AdoptedIncumbent)
        );
    }

    /// Seen in the moment between the lookup and this question, a process that
    /// has ended must not pass for a second instance.
    #[test]
    fn a_process_that_has_ended_is_not_a_second_instance() {
        let (mut child, _group, _) = start(DaemonId::Ops, 0, &["serve"]);
        let pid = child.id();
        let another = std::process::id();
        assert!(runs_outside_group(pid, another));
        assert!(!runs_outside_group(pid, pid));
        child.kill().unwrap();
        child.wait().unwrap();
        assert!(!runs_outside_group(pid, another));
    }

    #[tokio::test]
    async fn an_exit_after_an_operator_stop_starts_nothing() {
        let client = client();
        let (child, _group, port) = start(DaemonId::Ops, 0, &["once"]);
        let mut sup = entry(DaemonId::Ops, port.parse().unwrap());
        let spawned = SpawnedPgids::default();
        let pid = child.id();
        own(&mut sup, &spawned, child);
        sup.held_stopped = true;
        let answer = probe(&client, &sup).await;
        wait_for_exit(pid);

        assert_eq!(
            poll_step(&client, &mut sup, &spawned, "", &answer, None, LONG).await,
            PollStep::StoppedOnPurpose(Some(0))
        );
    }

    /// The takeover of an adopted daemon needs a free port, so a reviewer that
    /// is only slow to answer must count as holding its port.
    #[test]
    fn a_listener_on_every_interface_holds_the_reviewers_port() {
        let listener = std::net::TcpListener::bind((Ipv4Addr::UNSPECIFIED, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(port_held(DaemonId::Reviewer, port));

        let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(port_held(DaemonId::Reviewer, port));
    }
}
