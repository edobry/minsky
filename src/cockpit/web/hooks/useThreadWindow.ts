/**
 * The conversation thread's render window and the reader's position in it
 * (mt#3688).
 *
 * Extracted from `ConversationView` rather than written there because the two
 * concerns it holds — how much of the transcript is mounted, and where the
 * viewport sits in the whole of it — are one mechanism with one piece of state,
 * and the component is already 1.5k lines of unrelated rendering.
 *
 * @see ../widgets/ConversationView.tsx — the consumer
 * @see ../lib/scroll-pinning.ts — the pure geometry this composes
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useTransition } from "react";
import type { MutableRefObject, RefObject } from "react";
import {
  formatThreadPosition,
  scrollFraction,
  threadPositionFromScroll,
} from "../lib/scroll-pinning";

/**
 * Tail-first window (mt#2433): the measured cost on long sessions is the eager
 * MOUNT of every formatted block (265 blocks / ~1MB took >20s to first content;
 * the snapshot fetch itself is ~1s), so only the most recent INITIAL_TURNS
 * turns render on mount — the chat idiom: the operator cares about the newest
 * exchange.
 *
 * The window is a RENDER budget, not a fetch budget — the whole transcript is
 * already in memory (one snapshot request), so nothing is loading while turns
 * are hidden. mt#3688 made the reveal automatic on scroll for that reason: with
 * no network cost to amortize, asking the operator to click was buying nothing,
 * and the click landed exactly where a reader expects a boundary — so scrolling
 * to the top of a long conversation showed a control instead of its beginning.
 * OLDER_CHUNK bounds how much mounts per reveal; the chunking is what survives
 * of the original mechanism, since it is what the measurement above is about.
 */
export const INITIAL_TURNS = 50;
export const OLDER_CHUNK = 100;

/**
 * How many turns may stay mounted while the window is frozen (mt#3736).
 *
 * The freeze holds the window's START still so a reader who scrolled up is not
 * moved by arriving turns. Its END has to be bounded separately, or a reader
 * who parks in history during a long agent run accumulates mounted turns
 * without limit — and turn nodes are not memoized, so per-commit cost grows
 * with the count until the thread is exactly the eager-mount cost mt#2433
 * measured, arrived at gradually instead of at once (PR #2648 R1).
 *
 * Bounding the END rather than the start is what makes this free of any scroll
 * correction: turns that never mount below the reader cannot move what is above
 * them. The reader is already told content arrived — the return-to-newest
 * control — and taking it re-pins them, which releases the freeze and windows
 * back to the live tail.
 *
 * Sized off the budget this module already commits to rather than picked round:
 * `INITIAL_TURNS` plus two `OLDER_CHUNK` reveals is what a reader can mount by
 * hand in a couple of deliberate clicks, so it is a cost the thread is already
 * known to carry.
 */
export const MAX_FROZEN_TURNS = INITIAL_TURNS + OLDER_CHUNK * 2;

export interface ThreadWindow {
  /** How many turns sit above the rendered window, unmounted. */
  hiddenBefore: number;
  /**
   * The turn index the rendered window ends BEFORE — `totalTurns` unless the
   * freeze's cap is in force (mt#3736). Consumers slice
   * `[hiddenBefore, renderEnd)`.
   */
  renderEnd: number;
  /** How many turns sit below the rendered window, unmounted. */
  hiddenAfter: number;
  /** True while a reveal's render is in flight. */
  isRevealing: boolean;
  /** How many turns the in-flight reveal is mounting; `0` when none is. */
  revealingCount: number;
  /** Mount the next chunk of older turns, holding the reader's position. */
  revealOlder: () => void;
  /**
   * Tell the window whether the reader is pinned to the live tail (mt#3736).
   *
   * Called from the consumer's scroll sampler on every scroll frame; safe at
   * that rate because it bails out of the state update when nothing changes.
   */
  notePinned: (pinned: boolean) => void;
  /** Mount the whole transcript and go to its first turn. */
  revealFromStart: () => void;
  /** Mount far enough back that the turn at this index is inside the window. */
  revealTo: (index: number) => void;
  /** Repaint the position readout against a scrollport. */
  paintPosition: (port: Element | null) => void;
  positionFillRef: RefObject<HTMLSpanElement>;
  positionReadoutRef: RefObject<HTMLSpanElement>;
}

export function useThreadWindow({
  totalTurns,
  sessionKey,
  scrollportRef,
  pinnedRef,
  unfetchedTurns = 0,
  olderCursor,
}: {
  /** Every renderable turn the client HOLDS, hidden ones included. */
  totalTurns: number;
  /**
   * Renderable turns the SERVER still holds above everything fetched (mt#5358).
   *
   * Read by the position readout ONLY, never by the window arithmetic. The two
   * are different scales on purpose: the window decides what to mount out of
   * what the client has, and a turn that was never fetched cannot be mounted,
   * so folding it into `totalTurns` would derive a `hiddenBefore` pointing at
   * turns that do not exist in memory. The readout is the opposite case — it
   * says where the reader stands in the WHOLE conversation, and until this
   * parameter existed it was drawn against the fetched pages alone, so a reader
   * of a 600-turn conversation opened on `~50 / 50`.
   */
  unfetchedTurns?: number;
  /**
   * The server's paging cursor for older turns (`window.nextBefore`): turns
   * below it have not been fetched. `null` once nothing older remains;
   * `undefined` for a snapshot that was never paged.
   *
   * The ONLY signal that a page landed above the reader (PR #3929 R1). It moves
   * when, and only when, an older page arrives, whereas `unfetchedTurns` is a
   * readout estimate that a live append at the tail also lowers.
   */
  olderCursor?: number | null;
  /** Changing this resets the window back to the tail. */
  sessionKey: string | undefined;
  /** The element that actually scrolls the thread; resolved by the consumer. */
  scrollportRef: MutableRefObject<Element | null>;
  /** The consumer's live-tail pin flag, cleared when a reveal jumps to the top. */
  pinnedRef: MutableRefObject<boolean>;
}): ThreadWindow {
  /**
   * Where the rendered window STARTS, as an index into the turn list — `null`
   * until the operator has revealed anything.
   *
   * The null-vs-index distinction is load-bearing. While `null` the window is
   * DERIVED (`total - INITIAL_TURNS`) and therefore tracks the tail, so a live
   * session appending turns keeps showing the newest fifty — right for a reader
   * who has not scrolled. The first reveal turns it into an INDEX, which stops
   * moving, so later appends cannot push revealed history back out of the
   * window.
   *
   * Before mt#3688 both this and a separate "show all" flag were counts from
   * the TAIL, and `slice(length - count)` shifts forward as the tail grows: each
   * arriving turn silently re-hid one the operator had explicitly asked for. The
   * old "show all" carried a comment about exactly this hazard (PR #1667 R1) and
   * solved it only for itself; an index solves it for both, which is why the two
   * states collapse into this one — "show all" is just `revealedFrom === 0`.
   */
  const [revealedFrom, setRevealedFrom] = useState<number | null>(null);
  const [isRevealing, startReveal] = useTransition();
  /**
   * How many turns the in-flight reveal is mounting.
   *
   * Set OUTSIDE the transition so it commits with the pending render rather than
   * with the reveal it describes — the point is to name the work while it is
   * happening, and a value that arrived with the finished result would say
   * nothing the finished result does not already show.
   */
  const [revealingCount, setRevealingCount] = useState(0);

  /**
   * Where the window was standing when the reader scrolled up — `null` while
   * they are pinned to the tail (mt#3736).
   *
   * The tail-derived window below tracks the newest turns, which means each
   * arriving turn UNMOUNTS the oldest rendered one. That is right for a reader
   * at the bottom and wrong for everyone else: removing a turn's DOM takes its
   * height out from ABOVE the reader's scroll position, so the content under
   * their eyes slides up by that much. Nothing puts it back — the thread sets
   * `[overflow-anchor:none]` (see the correction below for why), and WebKit,
   * which the tray's window renders in, has no scroll anchoring to disable in
   * the first place.
   *
   * Freezing is the whole fix: while the reader is unpinned the window stops
   * moving, so no mounted turn is ever removed above them. It is the same
   * invariant `revealedFrom` already gives a reader who explicitly revealed
   * history ("later appends cannot push revealed history back out of the
   * window") — scrolling up is simply the other way to ask for it.
   *
   * Holding the start still means the tail keeps growing under a reader who
   * stays scrolled up, so the window's END is bounded separately by
   * {@link MAX_FROZEN_TURNS} — see its docblock for why bounding that end, and
   * not this start, is what keeps the whole mechanism free of scroll
   * corrections. Returning to the bottom clears the freeze and the window snaps
   * back to the tail, which is safe there precisely because removing height
   * above a reader who is AT the bottom shortens the scroll range under a
   * clamped `scrollTop`, and the browser absorbs that without moving what they
   * see.
   */
  const [frozenAt, setFrozenAt] = useState<number | null>(null);

  // A new session in the same mounted component windows back to the tail.
  useEffect(() => {
    setRevealedFrom(null);
    setFrozenAt(null);
  }, [sessionKey]);

  const hiddenBefore = revealedFrom ?? frozenAt ?? Math.max(0, totalTurns - INITIAL_TURNS);

  // The cap applies only to the FROZEN window. A reader at the tail, and a
  // reader who deliberately revealed history, both asked to see the newest turn
  // — truncating either would hide content they are looking at.
  const renderEnd =
    frozenAt !== null && revealedFrom === null
      ? Math.min(totalTurns, frozenAt + MAX_FROZEN_TURNS)
      : totalTurns;
  const hiddenAfter = Math.max(0, totalTurns - renderEnd);

  /**
   * The reveal in flight, if any: the scroll height BEFORE it, and whether it
   * was asked to land at the start rather than hold position.
   *
   * A ref rather than state because nothing renders from it and it must survive
   * the transition without scheduling a render of its own.
   */
  const revealPendingRef = useRef<{ previousScrollHeight: number; toStart: boolean } | null>(null);

  /**
   * The window state the callbacks read.
   *
   * Assigned during render, which is safe here precisely because nothing READS
   * it during render — only event handlers and effects do. That is what keeps
   * every callback below stable, so the consumer's scroll listener can stay
   * keyed on its scrollport alone rather than re-binding on every chunk.
   */
  const windowStateRef = useRef({ hiddenBefore, totalTurns, renderEnd, unfetchedTurns });
  windowStateRef.current = { hiddenBefore, totalTurns, renderEnd, unfetchedTurns };

  /**
   * Mount an earlier slice of the transcript.
   *
   * `useTransition` is doing real work here, not decoration. A reveal is a pure
   * state change — every turn is already in memory — so the only cost is React
   * mounting ~100 formatted blocks, which is exactly the cost mt#2433 measured
   * and long enough to feel. The transition keeps the scroll responsive across
   * that render AND makes the interval observable as `isRevealing`, which is
   * what lets the thread's boundary say "revealing" instead of leaving the
   * operator to guess whether the top is the beginning or a stall.
   */
  const reveal = useCallback(
    (nextHiddenBefore: number, toStart: boolean) => {
      if (revealPendingRef.current) return;
      if (nextHiddenBefore >= windowStateRef.current.hiddenBefore) return;
      revealPendingRef.current = {
        previousScrollHeight: scrollportRef.current?.scrollHeight ?? 0,
        toStart,
      };
      setRevealingCount(windowStateRef.current.hiddenBefore - nextHiddenBefore);
      startReveal(() => setRevealedFrom(nextHiddenBefore));
    },
    [scrollportRef]
  );

  const revealOlder = useCallback(() => {
    reveal(Math.max(0, windowStateRef.current.hiddenBefore - OLDER_CHUNK), false);
  }, [reveal]);

  /**
   * Freeze the window on the way up, release it on the way back down.
   *
   * Reads `windowStateRef` rather than `hiddenBefore` so the callback stays
   * stable — the consumer keys its scroll listener on the scrollport alone and
   * must not re-bind per chunk. The updater form makes the no-change case a
   * genuine bail-out (React compares with `Object.is`), which matters because
   * this runs once per scroll frame: pinned-and-already-null returns `null`,
   * unpinned-and-already-frozen returns the same number, and neither
   * re-renders.
   *
   * `current ?? …` rather than an unconditional capture: the freeze point is
   * where the reader LEFT the tail, not wherever the window happened to be on
   * the most recent frame of their scrolling.
   */
  const notePinned = useCallback((pinned: boolean) => {
    setFrozenAt((current) => (pinned ? null : (current ?? windowStateRef.current.hiddenBefore)));
  }, []);

  /**
   * Mount the whole transcript and go to its first turn.
   *
   * The ONE interaction allowed to mount everything in a single step, which is
   * why it is a deliberate click and why it announces itself: on the longest
   * transcripts this is the >20s-class render mt#2433 measured, and an operator
   * who chose it should see that it is working rather than a frozen thread.
   */
  const revealFromStart = useCallback(() => reveal(0, true), [reveal]);

  /**
   * Mount far enough back that the turn at `index` is inside the window.
   *
   * Not a reader gesture like {@link revealOlder} — this serves an ADDRESSED
   * arrival (mt#3791), where the caller already knows the one turn it has to
   * land on and the tail-first window may not have mounted it. Chunking would
   * only spread that arrival over several commits, so this reveals straight to
   * the index. It is a no-op once the turn is mounted, because `reveal` bails
   * when the window would not move backwards.
   *
   * `toStart: false` — the position-holding correction is the right neighbour
   * here rather than a jump to turn 0. The consumer's own scroll-to-target runs
   * after it (this hook's effects are declared first), so the correction costs
   * one superseded scroll write and never fights the landing.
   */
  const revealTo = useCallback((index: number) => reveal(Math.max(0, index), false), [reveal]);

  /**
   * Hold the reader's position across a reveal.
   *
   * Content prepended above the viewport pushes everything below it down by its
   * own height, so without a correction the thread jumps by a whole chunk the
   * instant the reveal commits. The web platform has a mechanism for exactly
   * this — CSS scroll anchoring — but per MDN it is unimplemented in WebKit,
   * which is what the tray's macOS window renders in, so it is unavailable on
   * the surface the operator actually reads. The thread therefore sets
   * `[overflow-anchor:none]` and corrects the scroll itself: one code path on
   * every engine, rather than a correction fighting an anchor on some of them
   * and carrying the whole load on others.
   *
   * Gated on the transition having COMMITTED (`!isRevealing`) so the correction
   * measures the thread with the new turns in the DOM, not the render that
   * merely started the reveal.
   *
   * **Known bound.** The correction is a height DELTA, so it assumes every pixel
   * the thread gained during the reveal was added above the reader. On a live
   * session that is not strictly true: a turn arriving at the TAIL inside the
   * same transition is counted too, and the reader is over-scrolled by its
   * height. The error is bounded by whatever arrived in that window — typically
   * one turn — and the reader is already told content arrived (`hasNewBelow`).
   * Anchoring on the previously-oldest turn's offset instead would be immune,
   * and is the move if this is ever observed to matter; it is not worth the DOM
   * bookkeeping for a case that needs an append to land inside a ~100ms window
   * while the operator is reading history.
   */
  useLayoutEffect(() => {
    const pending = revealPendingRef.current;
    if (!pending) return;
    const port = scrollportRef.current;

    if (isRevealing) {
      // The transition has STARTED but its turns are not mounted yet, so the
      // thread still measures pre-reveal — and this commit is much closer to
      // the one that mounts them than the click was. Re-baselining here shrinks
      // the window in which some OTHER height change (a markdown block settling,
      // an entity link resolving, the boundary row swapping variants) can land
      // above the reader and go uncompensated. Measured against a real
      // transcript, the click-time baseline drifted by up to ~18px; this
      // baseline does not.
      if (port) pending.previousScrollHeight = port.scrollHeight;
      return;
    }

    revealPendingRef.current = null;
    if (!port) return;
    if (pending.toStart) {
      port.scrollTop = 0;
      pinnedRef.current = false;
      return;
    }
    port.scrollTop += port.scrollHeight - pending.previousScrollHeight;
  });

  /**
   * The thread as of the last commit: its scroll height, and how many turns the
   * server still held above it. Read by the fetched-page hold below.
   */
  const lastCommitRef = useRef<{
    sessionKey: string | undefined;
    olderCursor: number | null | undefined;
    scrollHeight: number;
  } | null>(null);

  /**
   * Hold the reader's position across a FETCHED page, too (mt#5358).
   *
   * Since mt#4263 there are two ways turns arrive above the reader: a reveal
   * mounts turns the client already holds (corrected by the effect above), and
   * a page fetch brings in turns the client never had. The second lands as a
   * prop change rather than through `reveal`, so `revealPendingRef` is never
   * set and nothing corrected it — every page scrolled to the top shoved the
   * reader down by the whole page's height. Measured against a real 954-block
   * transcript: 126px prepended, scroll offset moved 0px.
   *
   * A page has landed exactly when the older-turns cursor ADVANCES within one
   * session: it was a number and is now smaller, or `null` (the last page).
   * Keyed on the cursor rather than on `unfetchedTurns` because that estimate
   * also drops when a live turn appends at the TAIL, and correcting for growth
   * below a reader parked in history would move them (PR #3929 R1).
   * The baseline is the scroll height at the PREVIOUS commit, which is the last
   * point the DOM is known to have measured pre-page; the same known bound as
   * the reveal correction applies (other height changes in that interval are
   * counted too). A session switch is not a page landing, so it re-baselines
   * instead of correcting.
   */
  useLayoutEffect(() => {
    const port = scrollportRef.current;
    const previous = lastCommitRef.current;
    if (
      port &&
      previous &&
      previous.sessionKey === sessionKey &&
      typeof previous.olderCursor === "number" &&
      (olderCursor === null ||
        (typeof olderCursor === "number" && olderCursor < previous.olderCursor)) &&
      !revealPendingRef.current
    ) {
      port.scrollTop += port.scrollHeight - previous.scrollHeight;
    }
    lastCommitRef.current = {
      sessionKey,
      olderCursor,
      scrollHeight: port?.scrollHeight ?? 0,
    };
  });

  const positionFillRef = useRef<HTMLSpanElement>(null);
  const positionReadoutRef = useRef<HTMLSpanElement>(null);

  /**
   * Paint where the viewport sits in the whole transcript.
   *
   * Written straight to the DOM rather than through state on purpose: this runs
   * on every scroll frame, and the thread has hundreds of unmemoized turn nodes
   * mounted below it, so a `setState` here would re-render all of them per
   * frame. Nothing else reads these two values, so nothing else needs them in
   * the React tree.
   */
  const paintPosition = useCallback((port: Element | null) => {
    const {
      hiddenBefore: hidden,
      totalTurns: held,
      renderEnd: end,
      unfetchedTurns: unfetched,
    } = windowStateRef.current;
    // The whole conversation is what the client holds plus what it has not
    // fetched (mt#5358), and every unfetched turn sits ABOVE every held one —
    // the fetch is tail-first — so the held-scale position shifts by exactly
    // that many.
    const total = held + unfetched;
    // The rendered count is passed explicitly because the freeze's cap can make
    // it smaller than `held - hidden` (mt#3736). Deriving it would put the
    // readout on a scale the scrollport no longer has, and a reader parked in
    // capped history would be told they are further along than they are.
    const position =
      unfetched +
      threadPositionFromScroll(scrollFraction(port), hidden, held, Math.max(0, end - hidden));
    if (positionFillRef.current) {
      // Drawn against the WHOLE transcript, deliberately NOT against the scroll
      // range. Those are different scales, and the track already carries the
      // unrendered region on the transcript scale — painting the fill on the
      // scroll scale put two rulers on one bar, so a reader 90% through the
      // MOUNTED turns appeared to be standing inside the region that is not
      // mounted. On this scale the fill meets the ghosted segment exactly when
      // the reader reaches the oldest rendered turn, which is what it means.
      const percent = total > 0 ? (position / total) * 100 : 100;
      positionFillRef.current.style.width = `${percent.toFixed(2)}%`;
    }
    if (positionReadoutRef.current) {
      positionReadoutRef.current.textContent = formatThreadPosition(position, total);
    }
  }, []);

  // Repaint after every commit — a reveal changes the scroll height under the
  // reader, so the fraction moves without any scroll event firing. Declared
  // AFTER the correction above so it measures the corrected position.
  useLayoutEffect(() => {
    paintPosition(scrollportRef.current);
  });

  return {
    hiddenBefore,
    renderEnd,
    hiddenAfter,
    isRevealing,
    revealingCount,
    revealOlder,
    notePinned,
    revealFromStart,
    revealTo,
    paintPosition,
    positionFillRef,
    positionReadoutRef,
  };
}
