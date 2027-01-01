// Live check of the cockpit window's draw watch (mt#7145).
//
//   cd cockpit-tray/src-tauri && cargo run --example draw_watch_live
//   ... --example draw_watch_live -- --app-timing    (the app's own pauses)
//   ... --example draw_watch_live -- --reload        (see 3)
//
// Opens a small window in the real webview, with the app's own `draw_watch.rs`
// and shorter pauses. It never touches the installed app or its services.
//
//   1. covered: hides the window for longer than the watch waits
//      -> the page must NOT be replaced.
//   2. frozen: stops THIS window's graphics helper with SIGSTOP, which is how
//      the 2026-12-31 black window is reproduced
//      -> the page must be replaced and draw again, with a new helper.
//   3. with --reload, instead of 1 and 2: freezes the helper, and once the
//      watch reports the window as stuck, asks for the replacement as Reload
//      does
//      -> the page must be replaced at once, and the new one must stay.
//
// Prints PASS or FAIL lines. Exit code 0 only when both pass. Keep the window
// uncovered while it runs: macOS draws nothing for a covered one.

macro_rules! tray_warn { ($($arg:tt)*) => { println!("log warn  {}", format!($($arg)*)) }; }
macro_rules! tray_error { ($($arg:tt)*) => { println!("log error {}", format!($($arg)*)) }; }

#[path = "../src/draw_watch.rs"]
mod draw_watch;

#[cfg(not(target_os = "macos"))]
fn main() {
    println!("SKIP: macOS only");
}

#[cfg(target_os = "macos")]
fn main() {
    live::run();
}

#[cfg(target_os = "macos")]
mod live {
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::panic::AssertUnwindSafe;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    use objc2::msg_send;
    use objc2::runtime::AnyObject;
    use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

    use super::draw_watch::{self, Timing};

    const LABEL: &str = "draw-watch-live";
    const FAST: Timing = Timing {
        every: Duration::from_secs(2),
        frame_wait: Duration::from_millis(500),
    };
    const PAGE: &str = "<!doctype html><title>draw watch</title>\
        <body style='background:#113;color:#fff;font:24px sans-serif'>\
        <p id=n>0</p><script>let i=0;(function t(){n.textContent=++i;requestAnimationFrame(t)})()</script>";

    #[derive(Debug, Clone, Copy, PartialEq)]
    struct Pids {
        page: i32,
        helper: i32,
    }

    pub(super) fn run() {
        let asked = |name: &str| std::env::args().any(|arg| arg == name);
        let reload = asked("--reload");
        let timing = if reload || asked("--app-timing") {
            draw_watch::TIMING
        } else {
            FAST
        };
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind a local port");
        let port = listener.local_addr().expect("local address").port();
        std::thread::spawn(move || serve(listener));

        let app = tauri::Builder::default()
            .setup(move |app| {
                let url = format!("http://127.0.0.1:{port}/").parse()?;
                WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(url))
                    .title("draw watch test (closes by itself)")
                    .inner_size(320.0, 200.0)
                    .position(40.0, 60.0)
                    .always_on_top(true)
                    .build()?;
                let handle = app.handle().clone();
                draw_watch::start(handle.clone(), LABEL, timing, || true, |_| {});
                std::thread::spawn(move || {
                    // A panic ends the run as a failure instead of leaving
                    // the window open.
                    let passed = std::panic::catch_unwind(AssertUnwindSafe(|| {
                        if reload {
                            check_reload(&handle, timing)
                        } else {
                            check(&handle, timing)
                        }
                    }));
                    std::process::exit(if passed.unwrap_or(false) { 0 } else { 1 });
                });
                Ok(())
            })
            .build(tauri::generate_context!())
            .expect("build the test app");
        app.run(|_, _| {});
    }

    fn serve(listener: TcpListener) {
        for stream in listener.incoming().flatten() {
            let mut stream = stream;
            let mut request = [0u8; 2048];
            // intentional-swallow: a request that breaks off needs no answer.
            let _ = stream.read(&mut request);
            let _ = write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{PAGE}",
                PAGE.len()
            );
        }
    }

    fn pids(window: &WebviewWindow) -> Pids {
        let (tx, rx) = mpsc::channel();
        window
            .with_webview(move |webview| {
                // SAFETY: the live WKWebView, on the main thread; both calls
                // return a `pid_t`.
                let read = unsafe {
                    let page = &*webview.inner().cast::<AnyObject>();
                    Pids {
                        page: msg_send![page, _webProcessIdentifier],
                        helper: msg_send![page, _gpuProcessIdentifier],
                    }
                };
                let _ = tx.send(read);
            })
            .expect("reach the window");
        rx.recv_timeout(Duration::from_secs(10))
            .expect("process ids")
    }

    fn report(name: &str, passed: bool, detail: String) -> bool {
        println!("{} {name}: {detail}", if passed { "PASS" } else { "FAIL" });
        passed
    }

    /// This window's own graphics helper, stopped. Ended when the check is over,
    /// also by a panic: by then it belongs to no page.
    struct Frozen(i32);

    impl Frozen {
        /// `None` for a pid that is no single process: 0 and below would signal
        /// a whole group.
        fn stop(helper: i32) -> Option<Self> {
            if helper <= 0 {
                return None;
            }
            println!("freezing this window's own graphics helper {helper}");
            // SAFETY: a signal to the helper that WebKit just named for our
            // window.
            unsafe { libc::kill(helper, libc::SIGSTOP) };
            Some(Self(helper))
        }
    }

    impl Drop for Frozen {
        fn drop(&mut self) {
            // SAFETY: as above; the pid is above 0.
            unsafe { libc::kill(self.0, libc::SIGKILL) };
        }
    }

    /// Wait until `done` accepts the process ids, or the time is up.
    fn wait_for(window: &WebviewWindow, limit: u64, done: impl Fn(Pids) -> bool) -> (Pids, u64) {
        let started = Instant::now();
        loop {
            std::thread::sleep(Duration::from_millis(500));
            let now = pids(window);
            if done(now) || started.elapsed() > Duration::from_secs(limit) {
                return (now, started.elapsed().as_secs());
            }
        }
    }

    fn is_new(now: Pids, old: Pids) -> bool {
        now.page > 0 && now.page != old.page && now.helper > 0 && now.helper != old.helper
    }

    fn check_reload(app: &AppHandle, timing: Timing) -> bool {
        let window = app.get_webview_window(LABEL).expect("the test window");
        // The watch must have seen the helper before it can miss it.
        std::thread::sleep(timing.every * 2);
        let first = pids(&window);
        let Some(_frozen) = Frozen::stop(first.helper) else {
            return report("starts with a helper", false, format!("{first:?}"));
        };
        // WebKit has given the helper up, and the watch has noticed.
        let (_, noticed) = wait_for(&window, 50, |now| now.helper == 0 && draw_watch::is_stuck());
        if !report(
            "the watch reports a stuck window",
            draw_watch::is_stuck(),
            format!("after {noticed}s"),
        ) {
            return false;
        }
        draw_watch::replace_page(&window, "asked for, as Reload does");
        let (now, took) = wait_for(&window, 15, |now| is_new(now, first));
        let replaced = report(
            "it is replaced when asked",
            is_new(now, first),
            format!("{now:?} after {took}s"),
        );
        // Long enough for the failures before the replacement to reach six, had
        // they been carried over.
        std::thread::sleep(timing.every * 5);
        let later = pids(&window);
        let stayed = report(
            "the new page stays",
            later == now && !draw_watch::is_stuck(),
            format!("{later:?}, stuck: {}", draw_watch::is_stuck()),
        );
        replaced && stayed
    }

    fn check(app: &AppHandle, timing: Timing) -> bool {
        std::thread::sleep(Duration::from_secs(6));
        let window = app.get_webview_window(LABEL).expect("the test window");
        let first = pids(&window);
        if !report(
            "starts with a page and a helper",
            first.page > 0 && first.helper > 0,
            format!("{first:?}"),
        ) {
            return false;
        }

        window.hide().expect("hide the window");
        // More than six checks at this pace.
        std::thread::sleep(timing.every * 8);
        window.show().expect("show the window");
        // The watch must have seen a helper before it can miss one.
        std::thread::sleep(timing.every * 3);
        let shown = pids(&window);
        let kept = report(
            "a hidden window is left alone",
            shown.page == first.page,
            format!("{shown:?}"),
        );

        let Some(_frozen) = Frozen::stop(shown.helper) else {
            return report("still has a helper", false, format!("{shown:?}"));
        };
        let (now, took) = wait_for(&window, 180, |now| is_new(now, shown));
        // Let the watch judge the new page: it must draw again.
        std::thread::sleep(timing.every * 4);
        let settled = pids(&window);
        let replaced = report(
            "a window that stopped drawing gets a new page",
            is_new(now, shown) && !draw_watch::is_stuck() && settled == now,
            format!("{now:?} after {took}s, stuck: {}", draw_watch::is_stuck()),
        );
        kept && replaced
    }
}
