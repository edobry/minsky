/**
 * The fetched-page position hold in `useThreadWindow` (mt#5358, PR #3929 R1).
 *
 * happy-dom has no layout, so the scrollport here is a plain object whose
 * `scrollHeight` the test sets by hand to stand in for content landing. That is
 * exactly the quantity the hold reads: it corrects `scrollTop` by the height
 * gained since the previous commit, and ONLY when the older-turns cursor
 * advanced. The live, real-layout check of the same hold is
 * `scripts/verify-conversation-orientation.ts`.
 */
import { describe, test, expect } from "bun:test";
import { renderHook } from "@testing-library/react";
import type { MutableRefObject } from "react";
import { useThreadWindow } from "./useThreadWindow";

type Props = { totalTurns: number; unfetchedTurns: number; olderCursor: number | null };

function setup(initial: Props) {
  const port = { scrollTop: 400, scrollHeight: 2000, clientHeight: 800 };
  const scrollportRef = { current: port } as unknown as MutableRefObject<Element | null>;
  const pinnedRef = { current: false };
  const hook = renderHook(
    (props: Props) => useThreadWindow({ ...props, sessionKey: "s1", scrollportRef, pinnedRef }),
    { initialProps: initial }
  );
  return { port, hook };
}

describe("useThreadWindow — fetched-page position hold", () => {
  test("an older page landing above the reader shifts scrollTop by the height it added", () => {
    const { port, hook } = setup({ totalTurns: 50, unfetchedTurns: 150, olderCursor: 150 });
    port.scrollHeight = 2600; // the older page's 600px lands above the reader
    hook.rerender({ totalTurns: 100, unfetchedTurns: 100, olderCursor: 100 });
    expect(port.scrollTop).toBe(1000);
  });

  test("the last page (cursor becomes null) is held too", () => {
    const { port, hook } = setup({ totalTurns: 50, unfetchedTurns: 50, olderCursor: 50 });
    port.scrollHeight = 2300;
    hook.rerender({ totalTurns: 100, unfetchedTurns: 0, olderCursor: null });
    expect(port.scrollTop).toBe(700);
  });

  test("a live append at the TAIL does not move a reader parked in history", () => {
    // The readout estimate drops by one (the server total has not caught up
    // with the client's appended turn), but the cursor has not moved: nothing
    // landed above the reader, so their position must not change.
    const { port, hook } = setup({ totalTurns: 50, unfetchedTurns: 150, olderCursor: 150 });
    port.scrollHeight = 2200; // the appended turn's height, BELOW the reader
    hook.rerender({ totalTurns: 51, unfetchedTurns: 149, olderCursor: 150 });
    expect(port.scrollTop).toBe(400);
  });
});
