/**
 * happy-dom lays nothing out, so a test about scrolling gives the document's scrolling element
 * sizes of its own. That element outlives the test: take them off again after each one, or the
 * tests that follow start scrolled.
 */
export function restoreScrollport(): void {
  const port = document.scrollingElement;
  if (!port) return;
  for (const name of ["scrollHeight", "clientHeight", "scrollTop"]) {
    Reflect.deleteProperty(port, name);
  }
}
