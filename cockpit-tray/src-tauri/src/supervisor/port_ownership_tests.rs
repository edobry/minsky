//! Who the tray may stop, and when a stopped service's port is free again.
//!
//! Every case runs a dummy process on a port the system picks. No test names a
//! live service's port, and every request goes to 127.0.0.1.
//!
//! The time a stop may take is [`PORT_RELEASE_GRACE_MS`] for each signal:
//! one grace period when the service exits on SIGTERM, two when it has to be
//! killed. [`stop_and_release_port`] answers `true` only if the port came free
//! inside those periods, so the tests assert its answer and hold no clock of
//! their own.
use super::*;
use std::io::{BufRead, BufReader};
use std::net::{Ipv4Addr, TcpListener};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Child, Stdio};

/// `service host mode`: serves a health answer naming `service`. `mode`:
/// - `obey`: SIGTERM ends it.
/// - `ignore`: SIGTERM does nothing.
/// - `worker`: a second process in the same group serves and ignores SIGTERM,
///   as a server under a wrapper can.
const DUMMY: &str = r#"
import os, signal, sys, time
from http.server import BaseHTTPRequestHandler
from socketserver import TCPServer
service, host, mode = sys.argv[1], sys.argv[2], sys.argv[3]
class Health(BaseHTTPRequestHandler):
    def do_GET(self):
        body = ('{"service":"%s"}' % service).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *args):
        pass
server = TCPServer((host, 0), Health)
if mode != "obey":
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
if mode == "worker" and os.fork() != 0:
    signal.signal(signal.SIGTERM, signal.SIG_DFL)
    server.socket.close()
    time.sleep(60)
    os._exit(0)
print(server.server_address[1], flush=True)
server.serve_forever()
"#;

/// A dummy service in its own process group, which is killed on drop.
struct Dummy {
    child: Option<Child>,
    group: u32,
    port: u16,
}

impl Dummy {
    fn start(service: &str, host: &str, mode: &str) -> Self {
        let mut child = Command::new("/usr/bin/python3")
            .env_clear()
            .process_group(0)
            .args(["-I", "-B", "-u", "-c", DUMMY, service, host, mode])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        Self {
            group: child.id(),
            child: Some(child),
            port: line.trim().parse().unwrap(),
        }
    }

    fn pid(&self) -> u32 {
        self.group
    }

    fn child(&mut self) -> &mut Child {
        self.child.as_mut().unwrap()
    }

    fn running(&mut self) -> bool {
        self.child().try_wait().unwrap().is_none()
    }
}

impl Drop for Dummy {
    fn drop(&mut self) {
        daemon_core::kill_group_force(self.group);
        if let Some(child) = &mut self.child {
            let _ = child.wait();
        }
    }
}

fn entry(id: DaemonId, port: u16) -> Sup {
    let mut registry = build_registry(Ownership::NATIVE);
    entry_mut(&mut registry, id).unwrap().daemon.port = port;
    let index = registry.iter().position(|sup| sup.id == id).unwrap();
    registry.swap_remove(index)
}

/// A client that reaches this machine and nothing else.
fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .resolve("localhost", (Ipv4Addr::LOCALHOST, 0).into())
        .redirect(reqwest::redirect::Policy::none())
        .pool_max_idle_per_host(0)
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap()
}

/// The entries the examples run on. What holds for them is the shared part of
/// the supervisor, which every entry goes through.
const EXAMPLES: [DaemonId; 2] = [DaemonId::Cockpit, DaemonId::Mcp];

/// Wait until `port` can be bound. One attempt is not enough here: a test
/// running beside this one can be starting a process at the moment the stop's
/// own probe closes its socket, and the new process holds that socket until it
/// runs its program. The limit only ends a run in which the port never frees;
/// how long a stop may take is what [`stop_and_release_port`] answers.
async fn assert_bindable(port: u16) {
    let freed = async {
        while TcpListener::bind((Ipv4Addr::LOCALHOST, port)).is_err() {
            tokio::time::sleep(Duration::from_millis(PORT_RELEASE_POLL_MS)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(30), freed)
        .await
        .unwrap_or_else(|_| panic!("port {port} never came free"));
}

#[tokio::test]
async fn bring_up_tells_its_own_service_from_a_strangers_and_from_a_free_port() {
    let client = client();
    for id in EXAMPLES {
        let ours = Dummy::start(entry(id, 0).daemon.expected_service, "127.0.0.1", "obey");
        assert_eq!(
            startup_action(&entry(id, ours.port), &client).await,
            DaemonAction::Adopt,
            "{id:?}"
        );
        let stranger = Dummy::start("someone-else", "127.0.0.1", "obey");
        assert_eq!(
            startup_action(&entry(id, stranger.port), &client).await,
            DaemonAction::Conflict,
            "{id:?}"
        );
        let port = stranger.port;
        drop(stranger);
        assert_eq!(
            startup_action(&entry(id, port), &client).await,
            DaemonAction::Spawn,
            "{id:?}"
        );
    }
}

#[tokio::test]
async fn a_strangers_listener_is_never_signalled() {
    let client = client();
    for id in EXAMPLES {
        let mut stranger = Dummy::start("someone-else", "127.0.0.1", "obey");
        let mut sup = entry(id, stranger.port);
        assert!(!entry_is_ours(&client, &sup).await, "{id:?}");
        assert!(
            !stop_and_release_port(&mut sup, &SpawnedPgids::default(), "", false).await,
            "{id:?}: the port is not free, and the stop must say so"
        );
        assert!(stranger.running(), "{id:?}");
        assert_eq!(
            port_holder(sup.daemon.port, "").map(|(pid, _)| pid),
            Some(stranger.pid()),
            "{id:?}: the conflict line has a holder to name"
        );
        // SIGTERM would have ended it before it could answer again.
        assert!(
            daemon_core::probe_health(&client, sup.daemon.port, sup.daemon.health_path)
                .await
                .is_ours("someone-else"),
            "{id:?}"
        );
    }
}

/// A restart of our own child, with a stranger on the port: the child goes and
/// the stranger stays.
#[tokio::test]
async fn stopping_our_child_leaves_the_stranger_on_its_port_alone() {
    let mut stranger = Dummy::start("someone-else", "127.0.0.1", "obey");
    let mut own = Dummy::start("minsky-mcp", "127.0.0.1", "obey");
    let mut sup = entry(DaemonId::Mcp, stranger.port);
    let spawned = SpawnedPgids::default();
    record_spawned(&spawned, sup.id.slug(), own.pid());
    sup.daemon.child = own.child.take();

    assert!(!stop_and_release_port(&mut sup, &spawned, "", false).await);
    assert!(sup.daemon.child.is_none());
    assert!(spawned.lock().unwrap().is_empty());
    assert_bindable(own.port).await;
    assert!(stranger.running());
}

#[tokio::test]
async fn a_stopped_child_leaves_its_port_free_even_if_its_worker_ignores_sigterm() {
    for mode in ["obey", "worker"] {
        let mut own = Dummy::start("minsky-cockpit", "127.0.0.1", mode);
        let mut sup = entry(DaemonId::Cockpit, own.port);
        let spawned = SpawnedPgids::default();
        record_spawned(&spawned, sup.id.slug(), own.pid());
        sup.daemon.child = own.child.take();

        assert!(
            stop_and_release_port(&mut sup, &spawned, "", true).await,
            "{mode}"
        );
        assert_bindable(own.port).await;
    }
}

#[tokio::test]
async fn an_adopted_service_is_stopped_and_killed_if_it_ignores_sigterm() {
    for (mode, signal) in [("obey", libc::SIGTERM), ("ignore", libc::SIGKILL)] {
        let mut adopted = Dummy::start("minsky-cockpit", "127.0.0.1", mode);
        let mut sup = entry(DaemonId::Cockpit, adopted.port);

        assert!(
            stop_and_release_port(&mut sup, &SpawnedPgids::default(), "", true).await,
            "{mode}"
        );
        assert_bindable(adopted.port).await;
        assert_eq!(
            adopted.child().wait().unwrap().signal(),
            Some(signal),
            "{mode}"
        );
    }
}

/// After a restart that could not have the port, the polls that follow name
/// the holder and start nothing, however long the outage lasts.
#[tokio::test]
async fn polls_after_a_failed_restart_name_the_holder_and_start_nothing() {
    let client = client();
    for id in EXAMPLES {
        let stranger = Dummy::start("someone-else", "127.0.0.1", "obey");
        let mut sup = entry(id, stranger.port);
        let spawned = SpawnedPgids::default();
        assert!(!stop_and_release_port(&mut sup, &spawned, "", false).await);

        let mut now = Instant::now();
        for _ in 0..3 {
            let probe =
                daemon_core::probe_health(&client, stranger.port, sup.daemon.health_path).await;
            let grace = Duration::from_millis(PORT_RELEASE_GRACE_MS);
            let step = poll_step(&client, &mut sup, &spawned, "", &probe, None, grace).await;
            assert_eq!(step, PollStep::NoChild, "{id:?}");
            sup.daemon.note_failed_poll(now);
            now += daemon_core::ADOPTED_TAKEOVER_AFTER;

            let mut seen = Vec::new();
            let mut counters = NoChildCounters::take_from(&mut sup.daemon);
            handle_health_down_no_child(
                &mut counters,
                now,
                now,
                stranger.port,
                &sup.daemon.labels,
                || port_held(id, stranger.port),
                |effect| match effect {
                    NoChildEffect::Notify(_) => {}
                    NoChildEffect::Spawn => seen.push("spawn"),
                    NoChildEffect::SetStatus(label) => seen.push(label),
                    NoChildEffect::PortHeld => seen.push("name the holder"),
                    NoChildEffect::ClearUptime => seen.push("clear uptime"),
                },
            );
            counters.write_back_to(&mut sup.daemon);
            assert_eq!(seen, ["name the holder", "clear uptime"], "{id:?}");
        }
    }
}

/// A service that dies as soon as it starts is not started again by the poll
/// that saw it die, nor by the ones that follow until the takeover wait is
/// over. Its status line keeps saying that the start failed.
#[test]
fn a_service_that_dies_at_once_stays_reported_and_is_retried_only_after_the_wait() {
    for id in EXAMPLES {
        let mut sup = entry(id, 0);
        let start = Instant::now();
        sup.daemon.last_spawn = Some(start);
        let mut seen = Vec::new();
        handle_child_exit(&mut sup, "", ExitClass::Crash, start, |sup, effect| {
            seen.push(match effect {
                ChildExitEffect::ClearUptime => "clear uptime",
                ChildExitEffect::Spawn => "spawn",
                ChildExitEffect::SetStatus(label) => {
                    sup.daemon.last_status = Some(label);
                    "status"
                }
                ChildExitEffect::Adopted | ChildExitEffect::Conflict => "other",
            })
        });
        assert_eq!(seen, ["clear uptime", "status"], "{id:?}");
        assert_eq!(sup.daemon.restart_timestamps.len(), 1, "{id:?}");
        let failed = format!("{}: start failed", sup.daemon.labels.display_name);
        let label = sup.daemon.last_status.clone().unwrap();
        assert!(label.starts_with(&failed), "{id:?}: {label}");

        sup.daemon.note_failed_poll(start);
        for (after, expected) in [
            (POLL_INTERVAL, "clear uptime"),
            (daemon_core::ADOPTED_TAKEOVER_AFTER, "spawn"),
        ] {
            let mut seen = Vec::new();
            let mut counters = NoChildCounters::take_from(&mut sup.daemon);
            handle_health_down_no_child(
                &mut counters,
                start + after,
                start + after,
                sup.daemon.port,
                &sup.daemon.labels,
                || false,
                |effect| match effect {
                    NoChildEffect::Notify(_) => {}
                    NoChildEffect::Spawn => seen.push("spawn"),
                    NoChildEffect::SetStatus(label) => seen.push(label),
                    NoChildEffect::PortHeld => seen.push("name the holder"),
                    NoChildEffect::ClearUptime => seen.push("clear uptime"),
                },
            );
            counters.write_back_to(&mut sup.daemon);
            assert_eq!(seen, [expected], "{id:?} after {after:?}");
        }
    }
}

/// Every reason a start gives up stays on the status line, not only a child
/// that exited.
#[test]
fn every_way_a_start_fails_stays_reported() {
    for id in EXAMPLES {
        for reason in [
            "bun not found",
            "repo not found",
            "database config refused (see tray log)",
            "start failed (see logs)",
            "start failed: boom (see logs)",
        ] {
            let mut sup = entry(id, 0);
            sup.daemon.last_status = Some(failure_label(&sup, reason));
            let now = Instant::now();
            sup.daemon.note_failed_poll(now);
            let mut seen = Vec::new();
            let mut counters = NoChildCounters::take_from(&mut sup.daemon);
            handle_health_down_no_child(
                &mut counters,
                now,
                now,
                sup.daemon.port,
                &sup.daemon.labels,
                || false,
                |effect| match effect {
                    NoChildEffect::Notify(_) => {}
                    NoChildEffect::Spawn => seen.push("spawn"),
                    NoChildEffect::SetStatus(label) => seen.push(label),
                    NoChildEffect::PortHeld => seen.push("name the holder"),
                    NoChildEffect::ClearUptime => seen.push("clear uptime"),
                },
            );
            assert_eq!(seen, ["clear uptime"], "{id:?}: {reason}");
        }
    }
}
