/**
 * @fileoverview Tests for the no-real-time-verdict ESLint rule.
 *
 * The invalid cases named "was in ..." are the code as it stood in that file before it was
 * repaired, cut down to the statements the rule reads.
 */

// eslint-disable-next-line no-restricted-imports -- ESLint rule tests must use .js extension for direct rule loading
import rule from "./no-real-time-verdict.js";
import { RuleTester } from "eslint";

const TEST_FILENAME = "src/domain/example.test.ts";
const FIXED_WAIT = "fixedWaitThenClaim";

const ruleTester = new RuleTester({
  languageOptions: { ecmaVersion: 2022, sourceType: "module" },
});

/** The statements as the body of an async test. */
const inTest = (body, before = "") => `${before}\ntest("a case", async () => { ${body} });`;
const valid = (name, code, filename = TEST_FILENAME) => ({ name, code, filename });
const invalid = (name, code, messageId) => ({
  name,
  code,
  filename: TEST_FILENAME,
  errors: [{ messageId }],
});

ruleTester.run("no-real-time-verdict", rule, {
  valid: [
    valid(
      "code that is no test may wait",
      `async function f() { await Bun.sleep(40); expect(calls.length).toBeGreaterThan(2); }`,
      "src/domain/example.ts"
    ),
    valid(
      "a wait that ends by an event",
      inTest(`await waitFor(() => calls.length > 2); expect(calls.length).toBeGreaterThan(2);`)
    ),
    valid(
      "a poll that ends by an event, with a pause between two looks",
      inTest(
        `while (calls.length < 3) await Bun.sleep(5); expect(calls.length).toBeGreaterThan(2);`
      )
    ),
    valid(
      "a poll with its pause in a block",
      inTest(
        `for (let i = 0; i < 500 && !done(); i++) { await Bun.sleep(5); }
         expect(calls.length).toBeGreaterThan(2);`
      )
    ),
    valid(
      "an event that is waited for after the fixed wait",
      inTest(`await Bun.sleep(5); await reply; expect(calls.length).toBeGreaterThan(0);`)
    ),
    valid(
      "a clock the test moves",
      inTest(`await pass(40); expect(calls.length).toBeGreaterThan(2);`)
    ),
    valid(
      "a quiet window: nothing more may happen, and a slow machine cannot make it happen",
      inTest(
        `await Bun.sleep(50); expect(calls).toEqual([]); expect(calls.length).toBe(1);
         expect(calls.length).toBeLessThanOrEqual(1); expect(fn).not.toHaveBeenCalled();`
      )
    ),
    valid(
      "one turn of the event loop",
      inTest(
        `await new Promise((r) => setTimeout(r, 0)); await Bun.sleep(0); expect(fn).toHaveBeenCalled();`
      )
    ),
    valid(
      "a lower bound on elapsed time: a slow machine only adds to it",
      inTest(
        `const start = performance.now(); await Bun.sleep(30);
         expect(performance.now() - start).toBeGreaterThanOrEqual(25);`
      )
    ),
    valid(
      "a comparison of two states after a quiet window",
      inTest(`await Bun.sleep(300); expect(left).toBeGreaterThan((limitMs - MINUTE) / 1000);`)
    ),
    valid(
      "a limit of seconds on work of milliseconds only bounds a hang",
      inTest(
        `const start = Date.now(); await run(); expect(Date.now() - start).toBeLessThan(5_000);`
      )
    ),
    valid("a short length is no elapsed time", inTest(`expect(text.length).toBeLessThan(500);`)),
    valid(
      "a difference that is no elapsed time",
      inTest(`const before = size(); await run(); expect(size() - before).toBeLessThan(200);`)
    ),
    valid(
      "a socket closed as the test ends, after what it asserts",
      inTest(`await Bun.sleep(700); expect(socket.destroyed).toBe(false); socket.destroy();`)
    ),
    valid(
      "a connection cut when the caller has the reply",
      inTest(`res.write(reply); await received; res.socket?.destroy();`)
    ),
    valid(
      "a connection cut on the next turn of the event loop, without a delay",
      inTest(`res.write(half); setTimeout(() => res.socket?.destroy());`)
    ),
    valid(
      "a connection cut on the next turn of the event loop, with a delay of 0",
      inTest(`res.write(half); setTimeout(() => res.socket?.destroy(), 0);`)
    ),
    valid(
      "an `act` that waits for an event",
      inTest(`await act(() => reply); expect(calls.length).toBeGreaterThan(0);`)
    ),
    valid(
      "a helper whose `act` waits for an event",
      inTest(
        `await settle(); expect(calls.length).toBeGreaterThan(0);`,
        `const settle = () => act(() => reply);`
      )
    ),
    valid(
      "a helper that only calls itself",
      inTest(
        `await settle(); expect(calls.length).toBeGreaterThan(0);`,
        `const settle = () => settle();`
      )
    ),
    valid(
      "a helper that does more than wait",
      inTest(
        `await settle(); expect(calls.length).toBeGreaterThan(0);`,
        `async function settle() { await Bun.sleep(5); await reply; }`
      )
    ),
  ],

  invalid: [
    invalid(
      "was in src/cockpit/principal-channel-poller.test.ts",
      inTest(
        `await settle(40); loop.stop(); expect(calls.length).toBeGreaterThan(2);`,
        `const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));`
      ),
      FIXED_WAIT
    ),
    invalid(
      "was in src/cockpit/conversation-summary-sweep.test.ts",
      inTest(
        `try { await waitForTick(5); expect(calls).toBeGreaterThan(0); } finally { stop(); }`,
        `async function waitForTick(ms) { await new Promise((resolve) => setTimeout(resolve, ms * 4)); }`
      ),
      FIXED_WAIT
    ),
    invalid(
      "was in src/commands/ops/loop-host.test.ts",
      inTest(`await Bun.sleep(20); expect(times.length).toBeGreaterThanOrEqual(2);`),
      FIXED_WAIT
    ),
    invalid(
      "a call expected after a fixed wait",
      inTest(`await new Promise((r) => { setTimeout(r, 10); }); expect(fn).toHaveBeenCalled();`),
      FIXED_WAIT
    ),
    invalid(
      "a fixed wait inside `act`",
      inTest(
        `await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
         expect(reads).toBeGreaterThan(0);`
      ),
      FIXED_WAIT
    ),
    invalid(
      "a fixed wait inside an async `act`",
      inTest(`await act(async () => { await Bun.sleep(10); }); expect(fn).toHaveBeenCalled();`),
      FIXED_WAIT
    ),
    invalid(
      "a helper that only waits inside `act`",
      inTest(
        `await settle(); expect(calls.length).toBeGreaterThan(0);`,
        `const settle = () => act(() => new Promise((r) => setTimeout(r, 20)));`
      ),
      FIXED_WAIT
    ),
    invalid(
      "was in src/mcp/shim/client.test.ts: cut after the reply",
      inTest(
        `await connect(async (res) => { res.write(reply); await Bun.sleep(20); res.socket?.destroy(); });`
      ),
      "cutAfterFixedWait"
    ),
    invalid(
      "was in src/mcp/shim/client.test.ts: death during the body",
      inTest(`res.write(half); setTimeout(() => res.socket?.destroy(), 10);`),
      "cutAfterFixedWait"
    ),
    invalid(
      "was in packages/shared/src/sync-file-lock.test.ts",
      inTest(`const started = Date.now(); run(); expect(Date.now() - started).toBeLessThan(500);`),
      "elapsedUnderLimit"
    ),
    invalid(
      "was in src/adapters/shared/commands/tasks/dispatch-command.test.ts",
      inTest(
        `const start = performance.now(); await run(); const elapsedMs = performance.now() - start;
         expect(elapsedMs).toBeLessThan(500);`
      ),
      "elapsedUnderLimit"
    ),
  ],
});
