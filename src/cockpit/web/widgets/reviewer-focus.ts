import { useLayoutEffect, useRef, type FocusEvent } from "react";

// Cockpit scrolls the content pane independently. scrollIntoView also moves the
// window when an expanded list leaves little space below the target.
export function focusInReviewer(
  target: HTMLElement | null,
  align: "start" | "nearest" = "nearest"
) {
  if (!target) return;
  const pane = target.closest("main");
  if (!pane) {
    target.focus();
    return;
  }
  target.focus({ preventScroll: true });
  const bounds = pane.getBoundingClientRect();
  const rect = target.getBoundingClientRect();
  const inset = Number.parseFloat(getComputedStyle(target).scrollMarginTop) || 0;
  if (align === "start" || rect.top < bounds.top + inset || rect.height > bounds.height) {
    pane.scrollTop += rect.top - bounds.top - inset;
  } else if (rect.bottom > bounds.bottom) {
    pane.scrollTop += rect.bottom - bounds.bottom;
  }
}

// An update can remove a whole PR or only the focused control inside it.
// Remember the original link while its row is still intact, before React
// removes descendants. A replacement commit must not inherit that focus.
export function useQueueFocus() {
  const focused = useRef<{ control: HTMLElement; link?: HTMLAnchorElement | null } | null>(null);

  useLayoutEffect(() => {
    const previous = focused.current;
    if (!previous || previous.control.isConnected) return;
    focused.current = null;
    if (document.activeElement !== document.body) return;
    focusInReviewer(
      previous.link?.isConnected ? previous.link : document.getElementById("open-prs")
    );
  });

  function onFocusCapture({ target }: FocusEvent<HTMLDivElement>) {
    const row = target.closest("[data-review-row]");
    focused.current = { control: target, link: row?.querySelector<HTMLAnchorElement>("a[id]") };
  }

  function onBlurCapture({ target }: FocusEvent<HTMLDivElement>) {
    // Removal itself can dispatch blur. Let the layout effect recover focus
    // before forgetting a control the reader intentionally left.
    queueMicrotask(() => {
      if (focused.current?.control === target && document.activeElement !== target) {
        focused.current = null;
      }
    });
  }

  return { onFocusCapture, onBlurCapture };
}
