// Live check of the cockpit window's draw watch (mt#7145).
//
//   cd cockpit-tray/src-tauri && cargo run --example draw_watch_live
//   ... --example draw_watch_live -- --app-timing    (the app's own pauses)
//
// Opens a small window in the real webview, with the app's own `draw_watch.rs`
// and shorter pauses. It never touches the installed app or its services.
//
//   1. covered: hides the window for longer than the watch waits
//      -> the page must NOT be replaced.
//   2. frozen: stops THIS window's graphics helper with SIGSTOP, which is how
//      the 2026-12-31 black window is reproduced
//      -> the page must be replaced and draw again, with a new helper.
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
        let timing = if std::env::args().any(|arg| arg == "--app-timing") {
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
                draw_watch::start(handle.clone(), LABEL, timing, || true);
                std::thread::spawn(move || {
                    let passed = check(&handle, timing);
                    std::process::exit(if passed { 0 } else { 1 });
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

        println!(
            "freezing this window's own graphics helper {}",
            shown.helper
        );
        // SAFETY: a signal to the helper that WebKit just named for our window.
        unsafe { libc::kill(shown.helper, libc::SIGSTOP) };
        let started = Instant::now();
        let mut now = shown;
        while started.elapsed() < Duration::from_secs(180) {
            std::thread::sleep(Duration::from_secs(1));
            now = pids(&window);
            if now.page != shown.page
                && now.page > 0
                && now.helper > 0
                && now.helper != shown.helper
            {
                break;
            }
        }
        let took = started.elapsed().as_secs();
        // Let the watch judge the new page: it must draw again.
        std::thread::sleep(timing.every * 4);
        let settled = pids(&window);
        let replaced = report(
            "a window that stopped drawing gets a new page",
            now.page != shown.page && !draw_watch::is_stuck() && settled == now,
            format!("{now:?} after {took}s, stuck: {}", draw_watch::is_stuck()),
        );
        // SAFETY: the helper frozen above; it no longer belongs to any page.
        unsafe { libc::kill(shown.helper, libc::SIGKILL) };
        kept && replaced
    }
}
