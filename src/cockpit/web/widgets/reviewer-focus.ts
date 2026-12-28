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
