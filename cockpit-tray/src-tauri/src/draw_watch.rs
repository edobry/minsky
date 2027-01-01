// Notice a visible window that no longer draws, and replace its page (mt#7145).
//
// WHAT GOES WRONG
//   WebKit paints a page in a separate graphics helper process. On a busy Mac
//   it can declare that helper unresponsive and drop it. Normally the helper
//   ends, the page's process sees the closed connection and starts a new one.
//   On 2026-12-31 a helper outlived WebKit's kill, the connection never closed,
//   and the page stayed attached to a helper nobody listened to: a black window
//   that Reload could not fix, because Reload keeps the page's process.
//
// WHAT THIS DOES
//   Every `Timing::every`, while the window is visible, it asks for one new
//   animation frame and reads the helper's process id. After `FAILED_CHECKS`
//   failures in a row it ends the page's process. Tauri's own handler then
//   reloads the page in a new process, which connects to a new helper.
//
// WHY BOTH SIGNS
//   In the incident the page still loaded. In a reproduction (the helper frozen
//   with SIGSTOP) its scripts hung as well. So neither "scripts answer" nor "the
//   page loaded" shows that the window draws.
//
// WHY NOT SOONER
//   WebKit's own recovery took up to 31 seconds in the incident. A minute lets
//   it finish first, because replacing the page loses text that was typed and
//   not sent.
//
// The page stays an untrusted client (ADR-023): it is asked through `eval` and
// gets no access to the app. The private WebKit calls are looked up before use,
// so a macOS version without one skips that check instead of crashing.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager, WebviewWindow};

/// Failed checks in a row before the page is replaced.
const FAILED_CHECKS: u32 = 6;

/// Automatic replacements allowed within [`REPLACEMENT_WINDOW`], so that a
/// fault this cannot repair does not become a reload loop.
const MAX_REPLACEMENTS: usize = 3;
const REPLACEMENT_WINDOW: Duration = Duration::from_secs(60 * 60);

/// How long the page or the main thread may take to answer one question.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(5);

/// Returns how many frames were drawn since the page loaded, and asks for one
/// more. Two readings that differ prove a frame in between.
const FRAME_JS: &str = "(function () { \
    var n = window.__minskyFramesDrawn || 0; \
    requestAnimationFrame(function () { \
        window.__minskyFramesDrawn = (window.__minskyFramesDrawn || 0) + 1; \
    }); \
    return String(n); \
})()";

/// Did the last check that counted fail? Read by Reload and Open Cockpit.
static STUCK: AtomicBool = AtomicBool::new(false);

/// Counts replaced pages. A check that ran across a replacement asked a page
/// that is gone, so its result is dropped.
static PAGES_REPLACED: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Copy)]
pub(crate) struct Timing {
    /// From the start of one check to the start of the next. A check that takes
    /// longer, because answers are slow, is followed by the next one at once.
    pub(crate) every: Duration,
    /// Time the page gets to draw the requested frame.
    pub(crate) frame_wait: Duration,
}

/// What the app uses. The live test passes shorter ones unless told otherwise.
pub(crate) const TIMING: Timing = Timing {
    every: Duration::from_secs(10),
    frame_wait: Duration::from_secs(3),
};

/// What macOS and WebKit say about the window right now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct View {
    /// On screen and not fully covered.
    visible: bool,
    display_asleep: bool,
    /// Process id of the graphics helper, 0 when WebKit has none. `None` when
    /// this macOS version does not offer the call.
    helper: Option<i32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Check {
    /// The window has no reason to draw, so nothing can be concluded.
    Skipped,
    Drawing,
    Failed(&'static str),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Action {
    Nothing,
    Replace(&'static str),
    /// The hourly limit is used up. Returned once, not on every later check.
    GiveUp(&'static str),
}

/// WebKit draws nothing for a hidden window or a dark display, and a page that
/// cannot reach its server is the recovery loop's case (`deeplink.rs`).
fn should_draw(view: View, server_up: bool) -> bool {
    view.visible && !view.display_asleep && server_up
}

/// `helper_seen`: a helper was reported before. Without that, 0 may only mean
/// that this WebKit draws without one.
fn judge(helper: Option<i32>, helper_seen: bool, before: Option<u64>, after: Option<u64>) -> Check {
    if helper == Some(0) && helper_seen {
        return Check::Failed("WebKit has no graphics helper for it");
    }
    match (before, after) {
        (Some(before), Some(after)) if before != after => Check::Drawing,
        (Some(_), Some(_)) => Check::Failed("the page drew no new frame"),
        _ => Check::Failed("the page did not answer"),
    }
}

/// Counts checks and decides. Pure, so the rules are testable without a window.
#[derive(Default)]
struct DrawWatch {
    failed: u32,
    replaced_at: VecDeque<Instant>,
    gave_up: bool,
}

impl DrawWatch {
    /// The page was replaced, by this watch or by the user: the new one gets
    /// the full number of checks. The hourly limit stays.
    fn page_replaced(&mut self) {
        self.failed = 0;
        self.gave_up = false;
    }

    fn record(&mut self, check: Check, now: Instant) -> Action {
        let reason = match check {
            Check::Skipped => return Action::Nothing,
            Check::Drawing => {
                self.failed = 0;
                self.gave_up = false;
                return Action::Nothing;
            }
            Check::Failed(reason) => reason,
        };
        self.failed = self.failed.saturating_add(1);
        if self.failed < FAILED_CHECKS {
            return Action::Nothing;
        }
        while self
            .replaced_at
            .front()
            .is_some_and(|at| now.duration_since(*at) >= REPLACEMENT_WINDOW)
        {
            self.replaced_at.pop_front();
        }
        if self.replaced_at.len() >= MAX_REPLACEMENTS {
            if self.gave_up {
                return Action::Nothing;
            }
            self.gave_up = true;
            return Action::GiveUp(reason);
        }
        self.page_replaced();
        self.replaced_at.push_back(now);
        Action::Replace(reason)
    }
}

/// Did the last check find that the window no longer draws?
pub(crate) fn is_stuck() -> bool {
    STUCK.load(Ordering::Acquire)
}

/// End the page's process. Tauri reloads the page when it is gone
/// (`tauri-runtime-wry`, web content process termination handler). That reload
/// fails while the server is down, so the caller also starts the recovery loop.
/// Does not wait, so it may be called on the main thread.
pub(crate) fn replace_page(window: &WebviewWindow, why: &str) {
    PAGES_REPLACED.fetch_add(1, Ordering::AcqRel);
    STUCK.store(false, Ordering::Release);
    let why = why.to_owned();
    let asked = window.with_webview(move |webview| {
        if native::end_page(&webview) {
            tray_warn!("replaced the page of the cockpit window: {why}");
        } else {
            tray_error!(
                "the cockpit window no longer draws ({why}), and this macOS version \
                 offers no way to replace its page; quit and reopen the app"
            );
        }
    });
    if let Err(e) = asked {
        tray_error!("could not reach the cockpit window to replace its page: {e}");
    }
}

/// Start the checks, once, for the window `label`. They do nothing while there
/// is no such window. `server_up` says whether the page could load at all.
/// `after_replace` runs after an automatic replacement.
pub(crate) fn start(
    app: AppHandle,
    label: &'static str,
    timing: Timing,
    server_up: impl Fn() -> bool + Send + 'static,
    after_replace: impl Fn(&AppHandle) + Send + 'static,
) {
    std::thread::spawn(move || {
        let mut watch = DrawWatch::default();
        let mut helper_seen = false;
        let mut replaced = PAGES_REPLACED.load(Ordering::Acquire);
        let mut next = Instant::now();
        loop {
            // From start to start, so that a page that keeps a check waiting
            // does not stretch the time until it is replaced.
            // A check that took longer still is followed by the next one, not
            // by a burst.
            next = (next + timing.every).max(Instant::now());
            std::thread::sleep(next.saturating_duration_since(Instant::now()));
            let Some(window) = app.get_webview_window(label) else {
                continue;
            };
            let check = check_window(&window, timing, &server_up, &mut helper_seen);
            let replaced_now = PAGES_REPLACED.load(Ordering::Acquire);
            if replaced_now != replaced {
                replaced = replaced_now;
                watch.page_replaced();
                continue;
            }
            if check != Check::Skipped {
                STUCK.store(check != Check::Drawing, Ordering::Release);
            }
            match watch.record(check, Instant::now()) {
                Action::Nothing => {}
                Action::Replace(reason) => {
                    replace_page(&window, reason);
                    // Counted already by `record`.
                    replaced = PAGES_REPLACED.load(Ordering::Acquire);
                    after_replace(&app);
                }
                Action::GiveUp(reason) => tray_error!(
                    "the cockpit window no longer draws ({reason}); its page was replaced \
                     {MAX_REPLACEMENTS} times within the hour, so it is left alone for now"
                ),
            }
        }
    });
}

/// One check. Blocks for up to a few answers, so never on the main thread.
fn check_window(
    window: &WebviewWindow,
    timing: Timing,
    server_up: &impl Fn() -> bool,
    helper_seen: &mut bool,
) -> Check {
    // No answer means the app's main thread is busy: that says nothing about
    // the page.
    let Some(view) = look(window) else {
        return Check::Skipped;
    };
    if !should_draw(view, server_up()) {
        return Check::Skipped;
    }
    let before = frames_drawn(window);
    // A page that did not answer once has failed already.
    let after = before.and_then(|_| {
        std::thread::sleep(timing.frame_wait);
        frames_drawn(window)
    });
    // Hidden or dark in the meantime: a missing frame is then expected.
    let Some(view) = look(window) else {
        return Check::Skipped;
    };
    if !should_draw(view, server_up()) {
        return Check::Skipped;
    }
    *helper_seen |= view.helper.is_some_and(|pid| pid > 0);
    judge(view.helper, *helper_seen, before, after)
}

fn look(window: &WebviewWindow) -> Option<View> {
    let (tx, rx) = mpsc::channel();
    window
        .with_webview(move |webview| {
            // intentional-swallow: the receiver is gone once the wait timed out.
            let _ = tx.send(native::read(&webview));
        })
        .ok()?;
    rx.recv_timeout(ANSWER_TIMEOUT).ok().flatten()
}

fn frames_drawn(window: &WebviewWindow) -> Option<u64> {
    let (tx, rx) = mpsc::channel();
    window
        .eval_with_callback(FRAME_JS, move |answer| {
            // intentional-swallow: the receiver is gone once the wait timed out.
            let _ = tx.send(answer);
        })
        .ok()?;
    parse_frames(&rx.recv_timeout(ANSWER_TIMEOUT).ok()?)
}

/// The answer arrives as JSON, here a string that holds a number.
fn parse_frames(answer: &str) -> Option<u64> {
    serde_json::from_str::<String>(answer.trim())
        .ok()?
        .parse()
        .ok()
}

#[cfg(target_os = "macos")]
mod native {
    use objc2::runtime::{AnyObject, Sel};
    use objc2::{msg_send, sel};
    use tauri::webview::PlatformWebview;

    use super::View;

    /// `NSWindowOcclusionStateVisible`.
    const VISIBLE: usize = 1 << 1;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGMainDisplayID() -> u32;
        fn CGDisplayIsAsleep(display: u32) -> u32;
    }

    fn offers(object: &AnyObject, call: Sel) -> bool {
        // SAFETY: every NSObject answers `respondsToSelector:`.
        unsafe { msg_send![object, respondsToSelector: call] }
    }

    /// Runs on the main thread, where `with_webview` calls its closure.
    pub(super) fn read(webview: &PlatformWebview) -> Option<View> {
        // SAFETY: Tauri hands out the live WKWebView and NSWindow for the
        // duration of the closure; null is handled.
        let (page, window) = unsafe {
            (
                webview.inner().cast::<AnyObject>().as_ref()?,
                webview.ns_window().cast::<AnyObject>().as_ref()?,
            )
        };
        // SAFETY: `occlusionState` returns an NSUInteger bit set, and the
        // private call a `pid_t`; the latter is only sent when it exists.
        unsafe {
            let state: usize = msg_send![window, occlusionState];
            let helper = offers(page, sel!(_gpuProcessIdentifier)).then(|| {
                let pid: i32 = msg_send![page, _gpuProcessIdentifier];
                pid
            });
            Some(View {
                visible: state & VISIBLE != 0,
                display_asleep: CGDisplayIsAsleep(CGMainDisplayID()) != 0,
                helper,
            })
        }
    }

    /// Main thread, as above. `false` when this macOS version has no such call.
    pub(super) fn end_page(webview: &PlatformWebview) -> bool {
        // SAFETY: as in `read`; the call takes and returns nothing.
        unsafe {
            let Some(page) = webview.inner().cast::<AnyObject>().as_ref() else {
                return false;
            };
            if !offers(page, sel!(_killWebContentProcessAndResetState)) {
                return false;
            }
            let _: () = msg_send![page, _killWebContentProcessAndResetState];
            true
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod native {
    use tauri::webview::PlatformWebview;

    // The fault and the calls are WebKit's on macOS, the only platform the app
    // ships for. Elsewhere every check is skipped.
    pub(super) fn read(_webview: &PlatformWebview) -> Option<super::View> {
        None
    }
    pub(super) fn end_page(_webview: &PlatformWebview) -> bool {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const BAD: Check = Check::Failed("test");

    fn repeat(watch: &mut DrawWatch, check: Check, times: u32, now: Instant) -> Vec<Action> {
        (0..times).map(|_| watch.record(check, now)).collect()
    }

    const SHOWN: View = View {
        visible: true,
        display_asleep: false,
        helper: Some(42),
    };

    #[test]
    fn replaces_on_the_sixth_failure_in_a_row() {
        let mut watch = DrawWatch::default();
        let now = Instant::now();
        assert_eq!(repeat(&mut watch, BAD, 5, now), vec![Action::Nothing; 5]);
        assert_eq!(watch.record(BAD, now), Action::Replace("test"));
        // The new page gets the full minute again.
        assert_eq!(repeat(&mut watch, BAD, 5, now), vec![Action::Nothing; 5]);
    }

    #[test]
    fn a_page_the_user_replaced_gets_the_full_number_of_checks() {
        let mut watch = DrawWatch::default();
        let now = Instant::now();
        repeat(&mut watch, BAD, 5, now);
        watch.page_replaced();
        assert_eq!(repeat(&mut watch, BAD, 5, now), vec![Action::Nothing; 5]);
        assert_eq!(watch.record(BAD, now), Action::Replace("test"));
    }

    #[test]
    fn one_good_check_starts_the_count_again() {
        let mut watch = DrawWatch::default();
        let now = Instant::now();
        repeat(&mut watch, BAD, 5, now);
        watch.record(Check::Drawing, now);
        assert_eq!(repeat(&mut watch, BAD, 5, now), vec![Action::Nothing; 5]);
    }

    #[test]
    fn skipped_checks_neither_count_nor_reset() {
        let mut watch = DrawWatch::default();
        let now = Instant::now();
        repeat(&mut watch, BAD, 5, now);
        assert_eq!(
            repeat(&mut watch, Check::Skipped, 50, now),
            vec![Action::Nothing; 50]
        );
        assert_eq!(watch.record(BAD, now), Action::Replace("test"));
    }

    #[test]
    fn stops_after_three_replacements_an_hour_and_says_so_once() {
        let mut watch = DrawWatch::default();
        let start = Instant::now();
        for _ in 0..MAX_REPLACEMENTS {
            assert_eq!(
                repeat(&mut watch, BAD, 6, start).last(),
                Some(&Action::Replace("test"))
            );
        }
        assert_eq!(
            repeat(&mut watch, BAD, 6, start).last(),
            Some(&Action::GiveUp("test"))
        );
        assert_eq!(
            repeat(&mut watch, BAD, 20, start),
            vec![Action::Nothing; 20]
        );
        assert_eq!(
            watch.record(BAD, start + REPLACEMENT_WINDOW),
            Action::Replace("test")
        );
    }

    #[test]
    fn a_good_check_does_not_lift_the_hourly_limit() {
        let mut watch = DrawWatch::default();
        let now = Instant::now();
        for _ in 0..MAX_REPLACEMENTS {
            repeat(&mut watch, BAD, 6, now);
            watch.record(Check::Drawing, now);
        }
        assert_eq!(
            repeat(&mut watch, BAD, 6, now).last(),
            Some(&Action::GiveUp("test"))
        );
    }

    #[test]
    fn only_a_window_that_should_draw_is_judged() {
        assert!(should_draw(SHOWN, true));
        assert!(!should_draw(SHOWN, false));
        assert!(!should_draw(
            View {
                visible: false,
                ..SHOWN
            },
            true
        ));
        assert!(!should_draw(
            View {
                display_asleep: true,
                ..SHOWN
            },
            true
        ));
    }

    #[test]
    fn a_new_frame_means_it_draws() {
        assert_eq!(judge(Some(42), true, Some(3), Some(4)), Check::Drawing);
        // Reloaded in between: the count starts at 0 again, and a page that
        // counts from there was drawn.
        assert_eq!(judge(Some(42), true, Some(9), Some(0)), Check::Drawing);
    }

    #[test]
    fn no_frame_and_no_answer_are_failures() {
        assert!(matches!(
            judge(Some(42), true, Some(3), Some(3)),
            Check::Failed(_)
        ));
        assert!(matches!(
            judge(Some(42), true, None, None),
            Check::Failed(_)
        ));
        assert!(matches!(
            judge(Some(42), true, Some(3), None),
            Check::Failed(_)
        ));
    }

    #[test]
    fn a_lost_helper_is_a_failure_even_when_the_page_answers() {
        assert!(matches!(
            judge(Some(0), true, Some(3), Some(4)),
            Check::Failed(_)
        ));
    }

    #[test]
    fn a_helper_that_was_never_reported_is_not_missed() {
        assert_eq!(judge(Some(0), false, Some(3), Some(4)), Check::Drawing);
        assert_eq!(judge(None, false, Some(3), Some(4)), Check::Drawing);
    }

    #[test]
    fn reads_the_frame_count_from_the_json_answer() {
        assert_eq!(parse_frames("\"17\""), Some(17));
        assert_eq!(parse_frames(""), None);
        assert_eq!(parse_frames("null"), None);
        assert_eq!(parse_frames("\"x\""), None);
    }
}
