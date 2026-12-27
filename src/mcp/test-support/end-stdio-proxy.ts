import type { MinskyStdioProxy } from "../stdio-proxy/proxy";

/**
 * Ends a proxy whose test started a child (mt#6397).
 *
 * A proxy starts a new child 200 ms after the old one ends, and an exit with code 0 never makes it
 * give up. One that a test leaves behind goes on starting processes, and arming timers, through
 * every test file that follows in the same process. `shutdown()` is no help here: it ends the
 * process that runs the tests.
 */
export async function endStdioProxy(proxy: MinskyStdioProxy): Promise<void> {
  proxy.spawnChild = async () => {};
  proxy["pendingProbe"]?.cancel();

  const child = proxy.currentChild;
  if (!child) return;
  child.removeAllListeners("close");
  proxy["tearDownPipes"](child);
  await proxy.killChild(child);
}
