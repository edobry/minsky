//! Per-service database launch identity (mt#5606).
//!
//! Opt-in only. When `<state dir>/local-service-database.json` is ABSENT every
//! service launches exactly as before ([`DbLaunch::Legacy`]). When it is present,
//! each supervised daemon launches with its own PostgreSQL role, DSN and TLS
//! directory, or does not launch at all ([`DbLaunch::Refused`]): a missing or
//! inconsistent opt-in must never silently start a service against another DB.
//!
//! The config file holds NO secret. It names, per service, the expected role and
//! two absolute paths: a `0600` file holding the DSN, and a `0700` directory
//! holding `ca.crt`, `tls.crt` and `tls.key` (each `0600`). The tray reads the DSN
//! at spawn time and hands it to the child through the environment only: never
//! argv, never a log line, never a `Debug` rendering.
//!
//! ```json
//! {"version":1,"services":{"cockpit":{"role":"minsky_cockpit",
//!   "dsnFile":"/abs/cockpit/dsn","tlsDir":"/abs/cockpit/tls"}, "...": {}}}
//! ```
//!
//! Every path must be absolute, free of `.`/`..`, and equal to its own
//! canonical form (so no symlinked component); files and directories are checked
//! with `symlink_metadata`. Ownership of the entries is the CALLER's concern
//! (`registry::Ownership`): an external Reviewer is not resolved at all.

use std::collections::BTreeMap;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};

use super::registry::DaemonId;

pub(crate) const CONFIG_FILE: &str = "local-service-database.json";

const URL_ENV: &str = "MINSKY_PERSISTENCE_POSTGRES_URL";
const SESSION_URL_ENV: &str = "MINSKY_POSTGRES_SESSION_URL";
const TLS_DIR_ENV: &str = "MINSKY_PERSISTENCE_POSTGRES_TLS_DIR";
const AUTO_MIGRATE_ENV: &str = "MINSKY_AUTO_MIGRATE";
const REVIEWER_MIGRATIONS_ENV: &str = "MINSKY_REVIEWER_MIGRATIONS";
const TLS_FILES: [&str; 3] = ["ca.crt", "tls.crt", "tls.key"];
/// Lowest accepted DSN port. The tunnel/NodePort is a high port; this keeps the
/// pooler (6543) and the default server port (5432) out.
const MIN_PORT: u16 = 10_000;

/// Inherited variables removed from the child under opt-in, so a shared shell or
/// launchd environment cannot supply a different database or role.
pub(crate) const SCRUBBED_ENV: &[&str] = &[
    "DATABASE_URL",
    "MINSKY_SESSIONDB_POSTGRES_URL",
    "MINSKY_POSTGRES_CONNECTION_STRING",
    "MINSKY_POSTGRES_URL",
    "MINSKY_PERSISTENCE_BACKEND",
    URL_ENV,
    SESSION_URL_ENV,
    TLS_DIR_ENV,
    AUTO_MIGRATE_ENV,
    REVIEWER_MIGRATIONS_ENV,
    "PGHOST",
    "PGHOSTADDR",
    "PGPORT",
    "PGUSER",
    "PGPASSWORD",
    "PGPASSFILE",
    "PGDATABASE",
    "PGSERVICE",
    "PGSERVICEFILE",
    "PGSSLMODE",
    "PGSSLROOTCERT",
    "PGSSLCERT",
    "PGSSLKEY",
];

/// How one daemon's database identity is decided at launch.
pub(crate) enum DbLaunch {
    /// No opt-in: today's behavior, environment untouched.
    Legacy,
    /// Opted in and verified. Values include the DSN: never print them.
    Env(Vec<(&'static str, String)>),
    /// Opted in but unusable. The reason names no secret and no file content.
    Refused(String),
}

impl std::fmt::Debug for DbLaunch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Legacy => write!(f, "Legacy"),
            Self::Env(v) => write!(f, "Env(<{} redacted vars>)", v.len()),
            Self::Refused(r) => write!(f, "Refused({r})"),
        }
    }
}

impl DbLaunch {
    pub(crate) fn env_remove(&self) -> &'static [&'static str] {
        match self {
            Self::Legacy => &[],
            _ => SCRUBBED_ENV,
        }
    }

    pub(crate) fn env(&self) -> &[(&'static str, String)] {
        match self {
            Self::Env(v) => v,
            _ => &[],
        }
    }

    pub(crate) fn refusal(&self) -> Option<&str> {
        match self {
            Self::Refused(r) => Some(r),
            _ => None,
        }
    }

    /// Under opt-in a listener the tray did not launch cannot be shown to run
    /// with this service's role, so it is never adopted or monitored as ours.
    pub(crate) fn blocks_adoption(&self) -> bool {
        !matches!(self, Self::Legacy)
    }
}

pub(crate) fn role_for(id: DaemonId) -> &'static str {
    match id {
        DaemonId::Cockpit => "minsky_cockpit",
        DaemonId::Mcp => "minsky_mcp",
        DaemonId::Ops => "minsky_native_ops",
        DaemonId::Reviewer => "minsky_native_reviewer",
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ConfigFile {
    version: u8,
    services: BTreeMap<String, Entry>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Entry {
    role: String,
    dsn_file: String,
    tls_dir: String,
}

/// Resolve the launch identity of each of `ids` from the config under `dir`.
pub(crate) fn resolve(dir: &Path, ids: &[DaemonId]) -> Vec<(DaemonId, DbLaunch)> {
    let all = |reason: &str| -> Vec<(DaemonId, DbLaunch)> {
        ids.iter()
            .map(|id| (*id, DbLaunch::Refused(reason.to_string())))
            .collect()
    };
    let file = dir.join(CONFIG_FILE);
    match file.symlink_metadata() {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return ids.iter().map(|id| (*id, DbLaunch::Legacy)).collect();
        }
        Ok(m) if m.is_file() && m.permissions().mode() & 0o777 == 0o600 => {}
        _ => return all("database config is unreadable, not a 0600 regular file"),
    }
    if !dir.is_absolute() {
        return all("state directory is not absolute");
    }
    if private_file(&file).is_err() {
        return all("database config must be private and owned by this user");
    }
    let Ok(bytes) = std::fs::read(&file) else {
        return all("database config is unreadable");
    };
    // Serde would also accept a positional array for the struct.
    if bytes.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'{') {
        return all("database config is malformed");
    }
    let Ok(mut cfg) = serde_json::from_slice::<ConfigFile>(&bytes) else {
        return all("database config is malformed");
    };
    if cfg.version != 1 {
        return all("database config version is unsupported");
    }
    if cfg
        .services
        .keys()
        .any(|k| DaemonId::from_slug(k).is_none())
    {
        return all("database config names an unknown service");
    }
    cfg.services
        .retain(|slug, _| ids.iter().any(|id| id.slug() == slug));
    if let Some(reason) = cross_entry_conflict(&cfg) {
        return all(reason);
    }
    let launches: Vec<_> = ids
        .iter()
        .map(|id| {
            let launch = match cfg.services.get(id.slug()) {
                None => DbLaunch::Refused(format!("no database entry for {}", id.slug())),
                Some(e) => match validate(*id, e) {
                    Ok(env) => DbLaunch::Env(env),
                    Err(r) => DbLaunch::Refused(format!("{}: {r}", id.slug())),
                },
            };
            (*id, launch)
        })
        .collect();
    // The route is shared. A partial update must not divide the native
    // services between the old and new databases.
    let mut routes = launches.iter().filter_map(|(_, launch)| {
        launch
            .env()
            .iter()
            .find(|(name, _)| *name == URL_ENV)
            .and_then(|(_, url)| url.split_once('@').map(|(_, route)| route))
    });
    if let Some(first) = routes.next() {
        if routes.any(|route| route != first) {
            return all("native services disagree on the database endpoint");
        }
    }
    launches
}

/// Two services sharing a credential or trust directory is a role mix-up whichever
/// one is "right", so it refuses every service rather than picking a victim.
fn cross_entry_conflict(cfg: &ConfigFile) -> Option<&'static str> {
    let entries: Vec<&Entry> = cfg.services.values().collect();
    for (i, a) in entries.iter().enumerate() {
        for b in &entries[i + 1..] {
            if a.role == b.role {
                return Some("two services share a role");
            }
            if a.dsn_file == b.dsn_file {
                return Some("two services share a DSN file");
            }
            let (ta, tb) = (Path::new(&a.tls_dir), Path::new(&b.tls_dir));
            if ta.starts_with(tb) || tb.starts_with(ta) {
                return Some("two services share or nest a TLS directory");
            }
        }
    }
    None
}

fn validate(id: DaemonId, e: &Entry) -> Result<Vec<(&'static str, String)>, &'static str> {
    let role = role_for(id);
    if e.role != role {
        return Err("configured role is not this service's role");
    }
    let dsn_path = Path::new(&e.dsn_file);
    private_file(dsn_path)?;
    private_dir(dsn_path.parent().ok_or("DSN file has no parent")?)?;
    let tls = Path::new(&e.tls_dir);
    private_dir(tls)?;
    for name in TLS_FILES {
        private_file(&tls.join(name))?;
    }
    let raw = std::fs::read_to_string(dsn_path).map_err(|_| "DSN file is unreadable")?;
    let dsn = raw.strip_suffix('\n').unwrap_or(&raw);
    check_dsn(dsn, role)?;
    let mut env = vec![
        ("MINSKY_PERSISTENCE_BACKEND", "postgres".to_string()),
        // The legacy alias also maps to persistence.postgres.connectionString.
        // Pin both so dotenv cannot restore an unrelated fallback.
        ("MINSKY_POSTGRES_URL", dsn.to_string()),
        (URL_ENV, dsn.to_string()),
        (SESSION_URL_ENV, dsn.to_string()),
        (TLS_DIR_ENV, e.tls_dir.clone()),
        (AUTO_MIGRATE_ENV, "false".to_string()),
    ];
    if id == DaemonId::Reviewer {
        env.push((REVIEWER_MIGRATIONS_ENV, "verify".to_string()));
    }
    Ok(env)
}

/// Accept only the fixed loopback database with full verification. Reasons never echo any part of the string.
fn check_dsn(dsn: &str, role: &str) -> Result<(), &'static str> {
    const BAD: &str = "DSN is not the required loopback verify-full form";
    if dsn.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(BAD);
    }
    let rest = dsn.strip_prefix("postgres://").ok_or(BAD)?;
    let (userinfo, rest) = rest.split_once('@').ok_or(BAD)?;
    let (user, pw) = userinfo.split_once(':').ok_or(BAD)?;
    if user != role {
        return Err("DSN role does not match the service's role");
    }
    if pw.is_empty() || pw.contains(['/', '?', '#', '\\']) || rest.contains('@') {
        return Err(BAD);
    }
    // Match decodeURIComponent on the client. Every percent triplet must
    // decode to valid UTF-8 and libpq cannot represent embedded NULs.
    let mut bytes = pw.bytes();
    let mut decoded = Vec::with_capacity(pw.len());
    while let Some(byte) = bytes.next() {
        if byte == b'%' {
            let mut digit = || {
                bytes
                    .next()
                    .and_then(|b| char::from(b).to_digit(16))
                    .ok_or(BAD)
            };
            decoded.push((digit()? * 16 + digit()?) as u8);
        } else {
            decoded.push(byte);
        }
    }
    if decoded.contains(&0) || std::str::from_utf8(&decoded).is_err() {
        return Err(BAD);
    }
    let (hostport, tail) = rest.split_once('/').ok_or(BAD)?;
    let (db, query) = tail.split_once('?').ok_or(BAD)?;
    let port = hostport.strip_prefix("127.0.0.1:").ok_or(BAD)?;
    match port.parse::<u16>() {
        Ok(p) if p >= MIN_PORT && port == p.to_string() => {}
        _ => return Err("DSN port is not an accepted high port"),
    }
    if db != "minsky" || query != "sslmode=verify-full" {
        return Err(BAD);
    }
    Ok(())
}

fn plain_absolute(p: &Path) -> Result<(), &'static str> {
    if !p.is_absolute()
        || p.components()
            .any(|c| matches!(c, Component::CurDir | Component::ParentDir))
    {
        return Err("path is not plain absolute");
    }
    // Equal to its canonical form means no symlinked component anywhere.
    let canonical: PathBuf = p.canonicalize().map_err(|_| "path is not accessible")?;
    if canonical != p {
        return Err("path traverses a symlink");
    }
    Ok(())
}

fn private_dir(p: &Path) -> Result<(), &'static str> {
    plain_absolute(p)?;
    let m = p
        .symlink_metadata()
        .map_err(|_| "directory is not accessible")?;
    if !m.is_dir()
        || m.uid() != unsafe { libc::geteuid() }
        || m.permissions().mode() & 0o777 != 0o700
    {
        return Err("directory is not a 0700 directory");
    }
    Ok(())
}

fn private_file(p: &Path) -> Result<(), &'static str> {
    plain_absolute(p)?;
    let m = p.symlink_metadata().map_err(|_| "file is not accessible")?;
    if !m.is_file()
        || m.uid() != unsafe { libc::geteuid() }
        || m.nlink() != 1
        || m.len() == 0
        || m.permissions().mode() & 0o777 != 0o600
    {
        return Err("file is not a non-empty 0600 regular file");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    const IDS: [DaemonId; 4] = DaemonId::ALL;
    const PW: &str = "fixture-password";
    const SCHEME: &str = "postgres";

    struct Fixture(PathBuf);
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn chmod(p: &Path, mode: u32) {
        std::fs::set_permissions(p, std::fs::Permissions::from_mode(mode)).unwrap();
    }

    fn dsn(role: &str, port: u16) -> String {
        format!("{SCHEME}://{role}:{PW}@127.0.0.1:{port}/minsky?sslmode=verify-full")
    }

    /// A synthetic state dir with four fully valid services.
    fn fixture(tag: &str) -> Fixture {
        let root = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("tray-db-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let mut services = serde_json::Map::new();
        for id in &IDS {
            let svc = root.join(id.slug());
            let tls = svc.join("tls");
            std::fs::create_dir_all(&tls).unwrap();
            chmod(&svc, 0o700);
            chmod(&tls, 0o700);
            for f in TLS_FILES {
                std::fs::write(tls.join(f), "x").unwrap();
                chmod(&tls.join(f), 0o600);
            }
            let dsn_file = svc.join("dsn");
            std::fs::write(&dsn_file, format!("{}\n", dsn(role_for(*id), 30000))).unwrap();
            chmod(&dsn_file, 0o600);
            services.insert(
                id.slug().to_string(),
                serde_json::json!({"role": role_for(*id),
                    "dsnFile": dsn_file, "tlsDir": tls}),
            );
        }
        write_cfg(
            &root,
            &serde_json::json!({"version": 1, "services": services}),
        );
        Fixture(root)
    }

    fn write_cfg(root: &Path, v: &serde_json::Value) {
        let f = root.join(CONFIG_FILE);
        let _ = std::fs::remove_file(&f);
        std::fs::write(&f, v.to_string()).unwrap();
        chmod(&f, 0o600);
    }

    fn launch(fx: &Fixture, id: DaemonId) -> DbLaunch {
        resolve(&fx.0, &IDS)
            .into_iter()
            .find(|(i, _)| *i == id)
            .unwrap()
            .1
    }

    fn env_of(l: &DbLaunch, k: &str) -> Option<String> {
        l.env()
            .iter()
            .find(|(n, _)| *n == k)
            .map(|(_, v)| v.clone())
    }

    #[test]
    fn absent_config_keeps_legacy_launch_and_inherited_env() {
        let dir = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join("tray-db-none");
        std::fs::create_dir_all(&dir).unwrap();
        let _ = std::fs::remove_file(dir.join(CONFIG_FILE));
        for (_, l) in resolve(&dir, &IDS) {
            assert!(matches!(l, DbLaunch::Legacy));
            assert!(l.env().is_empty() && l.env_remove().is_empty());
            assert!(!l.blocks_adoption());
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn each_service_gets_its_own_dsn_tls_dir_and_migration_policy() {
        let fx = fixture("ok");
        let mut seen = std::collections::HashSet::new();
        for id in IDS {
            let l = launch(&fx, id);
            let url = env_of(&l, URL_ENV).expect("verified launch carries a DSN");
            assert!(url.starts_with(&format!("postgres://{}:", role_for(id))));
            assert_eq!(env_of(&l, SESSION_URL_ENV), Some(url.clone()));
            assert_eq!(env_of(&l, AUTO_MIGRATE_ENV).as_deref(), Some("false"));
            assert_eq!(
                env_of(&l, REVIEWER_MIGRATIONS_ENV).as_deref(),
                (id == DaemonId::Reviewer).then_some("verify")
            );
            assert!(seen.insert(url) && seen.insert(env_of(&l, TLS_DIR_ENV).unwrap()));
            assert!(l.blocks_adoption());
            assert!(l.env_remove().contains(&"DATABASE_URL"));
            assert!(l.env_remove().contains(&"PGPASSWORD"));
        }
    }

    #[test]
    fn stale_listener_is_never_a_stop_target_and_rollback_restores_legacy() {
        use super::super::{
            apply_db_opt_in, build_registry, stop_with_resolver, Ownership, SpawnedPgids,
            StopTarget,
        };
        let fx = fixture("restart");
        for _ in 0..2 {
            let mut entries = build_registry(Ownership::NATIVE);
            apply_db_opt_in(&mut entries, &fx.0);
            for sup in &mut entries {
                assert!(sup.db.blocks_adoption());
                let target = stop_with_resolver(sup, &SpawnedPgids::default(), true, |_| {
                    panic!("unverified port owner must not be targeted")
                });
                assert!(matches!(target, StopTarget::Untouched));
            }
        }
        std::fs::remove_file(fx.0.join(CONFIG_FILE)).unwrap();
        for (_, launch) in resolve(&fx.0, &IDS) {
            assert!(matches!(launch, DbLaunch::Legacy));
        }
    }

    #[test]
    fn every_native_child_uses_the_same_route_and_its_own_credentials_after_restart() {
        use super::super::daemon_core::{build_command, DaemonSpawnSpec};
        use super::super::{apply_db_opt_in, build_registry, with_spawn_plan, Ownership};
        let fx = fixture("children");
        let external = Ownership::parse(
            br#"{"version":1,"reviewer":"external","packageLifecycle":"external"}"#,
        );
        for owner in [Ownership::NATIVE, external, external] {
            let mut entries = build_registry(owner);
            apply_db_opt_in(&mut entries, &fx.0);
            let reduced = entries.len() == 3;
            assert_eq!(reduced, owner == external);
            for sup in entries {
                let args = vec![
                    "-ec".to_string(),
                    r#"
                    test "$MINSKY_PERSISTENCE_BACKEND" = postgres
                    test "$MINSKY_PERSISTENCE_POSTGRES_URL" = "$MINSKY_POSTGRES_URL"
                    test "$MINSKY_POSTGRES_SESSION_URL" = "$MINSKY_POSTGRES_URL"
                    test "$MINSKY_AUTO_MIGRATE" = false
                    test -s "$MINSKY_PERSISTENCE_POSTGRES_TLS_DIR/tls.key"
                    test "$MINSKY_POSTGRES_URL" = "$(cat "$1/dsn")"
                    test -z "$PGPASSWORD"
                    if [ "$2" = reduced ]; then test "$PACKAGE_LIFECYCLE_ENABLED" = false; fi
                    "#
                    .into(),
                    "probe".into(),
                    sup.id.slug().into(),
                    if reduced && sup.id == DaemonId::Ops {
                        "reduced"
                    } else {
                        "normal"
                    }
                    .into(),
                ];
                with_spawn_plan(&sup, Path::new("/bin/sh"), &fx.0, "/usr/bin:/bin", |plan| {
                    let spec = DaemonSpawnSpec {
                        args: &args,
                        ..plan
                    };
                    assert!(build_command(&spec).status().unwrap().success());
                });
            }
        }
        std::fs::write(fx.0.join("mcp/dsn"), dsn("minsky_mcp", 31000)).unwrap();
        assert!(resolve(&fx.0, &IDS)
            .iter()
            .all(|(_, l)| l.refusal().is_some()));
    }

    #[test]
    fn absent_relative_marker_keeps_legacy_but_present_relative_marker_is_refused() {
        let path = PathBuf::from(format!("tray-relative-{}", std::process::id()));
        assert!(resolve(&path, &IDS)
            .iter()
            .all(|(_, v)| matches!(v, DbLaunch::Legacy)));
        std::fs::create_dir(&path).unwrap();
        let fx = Fixture(path);
        write_cfg(&fx.0, &serde_json::json!({"version":1,"services":{}}));
        assert!(resolve(&fx.0, &IDS)
            .iter()
            .all(|(_, v)| v.refusal().is_some()));
    }

    #[test]
    fn rollback_spawns_legacy_children_and_rejects_a_matching_incumbent_after_exit() {
        use super::super::daemon_core::{build_command, DaemonSpawnSpec};
        use super::super::{
            apply_db_opt_in, build_registry, poll_can_claim, with_spawn_plan, Ownership,
        };
        let fx = fixture("handback");
        for enabled in [true, false] {
            if !enabled {
                std::fs::remove_file(fx.0.join(CONFIG_FILE)).unwrap();
            }
            let mut entries = build_registry(Ownership::NATIVE);
            apply_db_opt_in(&mut entries, &fx.0);
            for sup in &mut entries {
                let child = with_spawn_plan(
                    sup,
                    Path::new("/bin/sh"),
                    &fx.0,
                    "/usr/bin:/bin",
                    |plan| {
                        let args=vec!["-ec".into(),if enabled {
                        "test -n \"$MINSKY_PERSISTENCE_POSTGRES_TLS_DIR\""
                    }else{
                        "test -z \"$MINSKY_PERSISTENCE_POSTGRES_TLS_DIR\" && test -z \"$MINSKY_POSTGRES_URL\""
                    }.into()];
                        let mut cmd = build_command(&DaemonSpawnSpec {
                            args: &args,
                            ..plan
                        });
                        if !enabled {
                            assert!(cmd
                                .get_envs()
                                .all(|(key, _)| !key.to_string_lossy().contains("POSTGRES")));
                            cmd.env_clear();
                        }
                        cmd.spawn().unwrap()
                    },
                );
                sup.daemon.child = Some(child);
                assert!(sup.daemon.child.as_mut().unwrap().wait().unwrap().success());
                assert_eq!(poll_can_claim(sup, true, None, "/usr/bin:/bin"), !enabled);
                assert!(sup.daemon.child.is_some());
            }
        }
    }

    #[test]
    fn retained_external_reviewer_cannot_block_registered_services() {
        let fx = fixture("retained");
        let mut cfg: serde_json::Value =
            serde_json::from_slice(&std::fs::read(fx.0.join(CONFIG_FILE)).unwrap()).unwrap();
        cfg["services"]["reviewer"] = cfg["services"]["mcp"].clone();
        write_cfg(&fx.0, &cfg);
        let native = [DaemonId::Mcp, DaemonId::Ops, DaemonId::Cockpit];
        assert!(resolve(&fx.0, &native)
            .iter()
            .all(|(_, v)| matches!(v, DbLaunch::Env(_))));
        assert!(resolve(&fx.0, &IDS)
            .iter()
            .all(|(_, v)| v.refusal().is_some()));
    }

    #[tokio::test]
    async fn restricted_supervisor_preserves_managed_starts_drains_only_its_child_and_excludes_external_work(
    ) {
        use super::super::daemon_core::{build_command, record_spawned, DaemonSpawnSpec};
        use super::super::{
            apply_db_opt_in, build_registry, drive_supervisor, native_drain, poll_can_claim,
            replacement_allowed, restricted_listener, startup_action, with_spawn_plan,
            DaemonAction, Effect, Ownership, SpawnedPgids, SupervisorCmd, SupervisorEvent,
        };
        use std::os::unix::process::CommandExt;
        let fx = fixture("drive");
        let external = Ownership::parse(
            br#"{"version":1,"reviewer":"external","packageLifecycle":"external"}"#,
        );
        let mut entries = build_registry(external);
        apply_db_opt_in(&mut entries, &fx.0);
        let id = DaemonId::Ops;
        let client = super::super::supervisor_client(true);
        let incumbent = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = incumbent.local_addr().unwrap().port();
        let spawned = SpawnedPgids::default();
        let mut starts = 0;
        let mut stops = 0;
        let mut duplicate = 0;
        use SupervisorCmd::{Restart, Shutdown, Start, Stop};
        let mut events = [
            Start(id),
            Start(id),
            Start(DaemonId::Reviewer),
            Restart(id),
            Stop(id),
            Start(id),
            Shutdown,
        ]
        .into_iter();
        drive_supervisor(
            &mut entries,
            async || SupervisorEvent::Command(events.next().unwrap()),
            |_, _| false,
            async |effect, sup| {
                assert_ne!(sup.id, DaemonId::Reviewer);
                if sup.id != id {
                    return;
                }
                if matches!(effect, Effect::BringUp) && sup.daemon.child.is_some() {
                    duplicate += 1;
                    return;
                }
                let path = "/usr/bin:/bin:/usr/sbin";
                if starts == 0 {
                    sup.daemon.port = port;
                    assert!(matches!(
                        startup_action(sup, &client).await,
                        DaemonAction::Conflict
                    ));
                    assert!(!replacement_allowed(sup, true));
                    let free = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
                    sup.daemon.port = free.local_addr().unwrap().port();
                    drop(free);
                    // A process that a test beside this one starts can hold the
                    // closed socket a moment longer.
                    assert!(super::super::wait_port_free(sup.daemon.port, 5_000).await);
                }
                if matches!(effect, Effect::Stop | Effect::Restart | Effect::Shutdown) {
                    sup.drain = native_drain::begin(sup, effect, path, &client).await;
                    assert!(sup.drain.is_some());
                    for _ in 0..100 {
                        if native_drain::advance(sup, &spawned, path).is_some() {
                            break;
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                    }
                    assert!(sup.daemon.child.is_none());
                    assert!(native_drain::begin(sup, effect, path, &client)
                        .await
                        .is_none());
                    assert!(!poll_can_claim(sup, true, None, path));
                    let previous = sup.daemon.port;
                    sup.daemon.port = port;
                    assert!(!replacement_allowed(sup, true));
                    assert!(native_drain::begin(sup, effect, path, &client)
                        .await
                        .is_none());
                    sup.daemon.port = previous;
                    stops += 1;
                }
                if matches!(effect, Effect::BringUp | Effect::Restart) {
                    use std::io::{BufRead, BufReader, Write};
                    assert!(matches!(
                        startup_action(sup, &client).await,
                        DaemonAction::Spawn
                    ));
                    assert!(replacement_allowed(sup, true));
                    let port_arg = sup.daemon.port.to_string();
                    let python = Path::new("/usr/bin/python3");
                    let mut child = with_spawn_plan(sup, python, &fx.0, path, |plan| {
                        let script = r#"
import os, sys, signal, socket
signal.alarm(15)
assert os.environ["PACKAGE_LIFECYCLE_ENABLED"] == "false"
assert os.environ["MINSKY_POSTGRES_URL"] == open("ops/dsn").read().strip()
print("starting")
assert sys.stdin.readline()
with socket.socket() as sock:
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(("127.0.0.1", int(sys.argv[1])))
    sock.listen()
    print("bound")
    redirected = False
    while True:
        conn, _ = sock.accept()
        with conn:
            request = conn.recv(4096)
            if not request:
                continue
            if not redirected:
                redirected = True
                conn.sendall(b"HTTP/1.1 302 Found\r\nLocation: /other\r\nConnection: close\r\n\r\n")
            else:
                conn.sendall(b'HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{"service":"minsky-ops"}')
"#;
                        let args = vec![
                            "-I".into(),
                            "-B".into(),
                            "-u".into(),
                            "-c".into(),
                            script.into(),
                            port_arg,
                        ];
                        build_command(&DaemonSpawnSpec {
                            args: &args,
                            ..plan
                        })
                        .process_group(0)
                        .stdin(std::process::Stdio::piped())
                        .stdout(std::process::Stdio::piped())
                        .spawn()
                        .unwrap()
                    });
                    let mut replies = BufReader::new(child.stdout.take().unwrap()).lines();
                    assert_eq!(replies.next().unwrap().unwrap(), "starting");
                    record_spawned(&spawned, sup.id.slug(), child.id());
                    sup.daemon.child = Some(child);
                    let managed_port = sup.daemon.port;
                    sup.daemon.port = port;
                    let before = restricted_listener(sup, path);
                    assert!(!poll_can_claim(sup, true, before, path));
                    assert!(!replacement_allowed(sup, true));
                    sup.daemon.port = managed_port;
                    writeln!(
                        sup.daemon.child.as_mut().unwrap().stdin.take().unwrap(),
                        "bind"
                    )
                    .unwrap();
                    assert_eq!(replies.next().unwrap().unwrap(), "bound");
                    let before = restricted_listener(sup, path);
                    let redirected=super::super::daemon_core::probe_endpoint(&client,managed_port,"/health",true).await;
                    assert!(!poll_can_claim(sup,redirected.is_ours("minsky-ops"),before,path));
                    let before=restricted_listener(sup,path);
                    let direct=super::super::daemon_core::probe_endpoint(&client,managed_port,"/health",true).await;
                    assert!(poll_can_claim(sup,direct.is_ours("minsky-ops"),before,path));
                    starts += 1;
                }
            },
        )
        .await;
        assert_eq!((starts, stops, duplicate), (3, 3, 0));
        assert!(spawned.lock().unwrap().is_empty());
        assert!(std::net::TcpStream::connect(incumbent.local_addr().unwrap()).is_ok());
    }

    #[test]
    fn invalid_credential_escapes_refuse_launch() {
        let role = role_for(DaemonId::Mcp);
        for bad in ["%", "%2", "%QQ", "%00", "%ff", "%C3%28"] {
            assert!(check_dsn(&dsn(role, 30000).replace(PW, bad), role).is_err());
        }
        assert!(check_dsn(&dsn(role, 30000).replace(PW, "pw%23%40%C3%A9"), role).is_ok());
    }

    #[test]
    fn rejects_authority_delimiters_in_password() {
        for bad in ["bad/secret", "bad?secret", "bad#secret", "bad\\secret"] {
            let role = role_for(DaemonId::Mcp);
            assert!(check_dsn(&dsn(role, 30000).replace(PW, bad), role).is_err());
        }
    }

    #[test]
    fn a_wrong_role_in_one_dsn_refuses_only_that_service() {
        let fx = fixture("role");
        let f = fx.0.join("mcp/dsn");
        std::fs::write(&f, format!("{}\n", dsn("minsky_cockpit", 30001))).unwrap();
        assert!(launch(&fx, DaemonId::Mcp).refusal().is_some());
        assert!(launch(&fx, DaemonId::Cockpit).refusal().is_none());
    }

    #[test]
    fn dsn_forms_outside_the_contract_are_refused() {
        let role = "minsky_mcp";
        let valid = dsn(role, 30001);
        assert!(check_dsn(&valid, role).is_ok());
        for bad in [
            dsn(role, 6543),
            dsn(role, 5432),
            valid.replace("30001", "70000"),
            valid.replace("127.0.0.1", "db.example"),
            valid.replace("verify-full", "require"),
            format!("{valid}&x=1"),
            valid.replace("/minsky?", "/other?"),
            valid.replace(PW, ""),
            format!("{valid}\nX=1"),
            dsn("postgres", 30001),
        ] {
            let err = check_dsn(&bad, role).unwrap_err();
            assert!(!err.contains(PW), "reason must not echo the DSN");
        }
    }

    #[test]
    fn unsafe_files_and_directories_are_refused() {
        let fx = fixture("perm");
        chmod(&fx.0.join("cockpit/dsn"), 0o644);
        chmod(&fx.0.join("mcp/tls"), 0o755);
        std::fs::remove_file(fx.0.join("ops/tls/tls.key")).unwrap();
        let rv = fx.0.join("reviewer/tls/ca.crt");
        std::fs::remove_file(&rv).unwrap();
        symlink(fx.0.join("ops/tls/ca.crt"), &rv).unwrap();
        for id in IDS {
            assert!(launch(&fx, id).refusal().is_some(), "{id:?} must refuse");
        }
    }

    #[test]
    fn a_symlinked_dsn_file_or_ancestor_is_refused() {
        let fx = fixture("link");
        let real = fx.0.join("cockpit/dsn");
        let moved = fx.0.join("cockpit/real-dsn");
        std::fs::rename(&real, &moved).unwrap();
        symlink(&moved, &real).unwrap();
        assert!(launch(&fx, DaemonId::Cockpit).refusal().is_some());
        let alias = fx.0.join("alias");
        symlink(fx.0.join("mcp"), &alias).unwrap();
        assert!(plain_absolute(&alias.join("dsn")).is_err());
    }

    #[test]
    fn shared_or_nested_credentials_refuse_every_service() {
        let fx = fixture("share");
        let text = std::fs::read_to_string(fx.0.join(CONFIG_FILE)).unwrap();
        let mut v: serde_json::Value = serde_json::from_str(&text).unwrap();
        v["services"]["mcp"]["tlsDir"] = v["services"]["cockpit"]["tlsDir"].clone();
        write_cfg(&fx.0, &v);
        assert!(resolve(&fx.0, &IDS)
            .iter()
            .all(|(_, l)| l.refusal().is_some()));
    }

    #[test]
    fn malformed_or_unknown_config_refuses_every_service() {
        let fx = fixture("bad");
        for body in [
            "[1,[]]".to_string(),
            "{\"version\":1,\"services\":{},\"extra\":1}".to_string(),
            "{\"version\":2,\"services\":{}}".to_string(),
            "{\"version\":1,\"services\":{\"web\":{\"role\":\"r\",\"dsnFile\":\"/a\",\"tlsDir\":\"/b\"}}}"
                .to_string(),
            "not json".to_string(),
        ] {
            let f = fx.0.join(CONFIG_FILE);
            std::fs::remove_file(&f).unwrap();
            std::fs::write(&f, body).unwrap();
            chmod(&f, 0o600);
            assert!(resolve(&fx.0, &IDS).iter().all(|(_, l)| l.refusal().is_some()));
        }
        chmod(&fx.0.join(CONFIG_FILE), 0o644);
        assert!(resolve(&fx.0, &IDS)
            .iter()
            .all(|(_, l)| l.refusal().is_some()));
    }

    #[test]
    fn a_native_service_without_an_entry_is_refused_not_defaulted() {
        let fx = fixture("missing");
        let text = std::fs::read_to_string(fx.0.join(CONFIG_FILE)).unwrap();
        let mut v: serde_json::Value = serde_json::from_str(&text).unwrap();
        v["services"].as_object_mut().unwrap().remove("ops");
        write_cfg(&fx.0, &v);
        assert!(launch(&fx, DaemonId::Ops).refusal().is_some());
        assert!(launch(&fx, DaemonId::Mcp).refusal().is_none());
    }

    #[test]
    fn an_external_reviewer_is_not_resolved_and_needs_no_entry() {
        let fx = fixture("ext");
        let text = std::fs::read_to_string(fx.0.join(CONFIG_FILE)).unwrap();
        let mut v: serde_json::Value = serde_json::from_str(&text).unwrap();
        v["services"].as_object_mut().unwrap().remove("reviewer");
        write_cfg(&fx.0, &v);
        let native: Vec<_> = IDS
            .into_iter()
            .filter(|i| *i != DaemonId::Reviewer)
            .collect();
        assert!(resolve(&fx.0, &native)
            .iter()
            .all(|(_, l)| l.refusal().is_none()));
    }

    #[test]
    fn the_child_command_scrubs_inherited_db_env_and_carries_only_its_own() {
        use super::super::daemon_core::{build_command, DaemonSpawnSpec};
        let fx = fixture("cmd");
        let l = launch(&fx, DaemonId::Mcp);
        let (prog, cwd, args) = (PathBuf::from("/usr/bin/true"), PathBuf::from("/"), vec![]);
        let spec = DaemonSpawnSpec {
            program: &prog,
            args: &args,
            cwd: &cwd,
            path_env: "/usr/bin",
            stdout_log: "unused",
            stderr_log: "unused",
            extra_env: &[],
            env_remove: l.env_remove(),
            secret_env: l.env(),
        };
        let cmd = build_command(&spec);
        let envs: std::collections::HashMap<_, _> = cmd
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.map(|v| v.to_string_lossy().into_owned()),
                )
            })
            .collect();
        assert_eq!(envs["DATABASE_URL"], None, "removal is recorded");
        assert_eq!(envs["PGPASSWORD"], None);
        let url = envs[URL_ENV].clone().unwrap();
        assert!(url.starts_with("postgres://minsky_mcp:"));
        assert_eq!(envs[SESSION_URL_ENV], envs[URL_ENV]);
        assert_eq!(
            envs[REVIEWER_MIGRATIONS_ENV], None,
            "verify is reviewer-only"
        );
        let argv: Vec<_> = cmd.get_args().collect();
        assert!(argv.is_empty(), "no credential reaches argv");
        // Legacy leaves the environment untouched.
        let legacy = DaemonSpawnSpec {
            env_remove: &[],
            secret_env: &[],
            ..spec
        };
        assert_eq!(build_command(&legacy).get_envs().count(), 1, "PATH only");
    }

    #[test]
    fn no_rendering_of_a_verified_launch_contains_the_password() {
        let fx = fixture("redact");
        let l = launch(&fx, DaemonId::Reviewer);
        assert!(!format!("{l:?}").contains(PW));
        for (_, l) in resolve(&fx.0, &IDS) {
            assert!(!l.refusal().unwrap_or("").contains(PW));
        }
    }
}
