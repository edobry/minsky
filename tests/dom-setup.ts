/**
 * DOM test preload (mt#2152)
 *
 * Registers happy-dom globals (window, document, etc.) for React component
 * testing with @testing-library/react. This file MUST be loaded as a separate
 * preload BEFORE the main tests/setup.ts so that DOM globals are available
 * when @testing-library/react is imported.
 *
 * NOT added to bunfig.toml's global preload — only used via the
 * `test:components` script or explicit `--preload ./tests/dom-setup.ts`.
 * This keeps server-side tests unaffected by DOM globals.
 */
import { beforeEach } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { installReactRenderErrorCapture } from "./react-render-error-capture";

GlobalRegistrator.register();

// mt#4801: reset the URL between tests.
//
// `useListControls` (src/cockpit/web/lib/useListControls.ts) persists page,
// sort and filter state in the query string — read at mount via
// `useState(() => window.location.search)` and written via
// `window.history.replaceState`. It does that DELIBERATELY and without a
// router, so `MemoryRouter` does not isolate it: `window.location` is one
// object per bun process, shared by every test and every test FILE in a
// `test:components` run.
//
// Nothing reset it, so query params ACCUMULATED across the whole suite. Every
// consumer contributes under its own prefix — ChangesetsPage, MemoriesPage,
// AsksPage, Workstreams, MemoriesList, Agents, TaskList — and a later test
// mounts already filtered by an earlier one's selection.
//
// Measured at the head of `ChangesetsPage.test.tsx`'s 'last 7d' test:
//
//   isolation:  search=""
//   full suite: search="?mem_f_untagged=true&changesets_f_age=24h"
//
// `changesets_f_age=24h` leaked from the preceding test in the SAME file;
// `mem_f_untagged=true` from a different file entirely. The page therefore
// mounted with the 24h filter applied and rendered "2 active", so that test's
// `waitFor(/3 active/)` could never match — it failed at a 1s budget and still
// failed at 15s, because nothing was ever going to settle.
//
// Why it passed in isolation, which is what made it look like a load-sensitive
// flake: an isolated run is fast (716ms for 17 tests) and the `replaceState`
// effect had not flushed before teardown, so the URL stayed clean. Under full
// suite load it flushes and persists. That timing dependence is the race — the
// budget was never the problem, and raising it would have fixed nothing.
//
// Registered here rather than in each test file for the same reason the
// mt#4130 capture above is: this preload is loaded by exactly the population
// that renders React and mutates the URL, and a per-file fix leaves every
// other consumer still leaking into the shared object.
// Clears SEARCH and HASH only, preserving `pathname` (PR #3542 R1). The leak is
// entirely in the query string, so resetting the path was collateral — and not
// harmless: `useListControls.ts:128` and `memories-url.ts:78` both BUILD the url
// they write from `window.location.pathname`, and `useListControls.test.ts`,
// `MemoriesPage.test.tsx` and `MemoriesList.test.tsx` each capture
// `window.location.href` to restore later. Forcing "/" would have changed what
// those write and what they consider "original", for no benefit here.
beforeEach(() => {
  window.history.replaceState(null, "", window.location.pathname);
});

// Reset `localStorage` between tests, for the same reason as the URL above: it
// is one object per bun process, shared by every test FILE in a
// `test:components` run, and cockpit state is persisted there (the selected
// project, open tabs, pane widths).
//
// The case that reached CI: `Rail.attention-elsewhere.test.tsx` sets
// `cockpit.project.v1` to `edobry/peezombie` inside its tests and clears storage
// only BEFORE each one, so its last test leaves the key set. `TaskList.test.tsx`'s
// project-badge test uses a fixture project with that slug, so `ProjectProvider`
// mounted with a valid selection and every badge was hidden. The test waited 1s
// for a badge that was never going to render.
//
// It looked like a timing flake because Bun's file order varies between runs:
// the test failed on the runs where the Rail file happened to come first
// (CI runs 49948592365 and 50046412290) and passed otherwise. Measured: the
// TaskList file alone, 0 failures in 360 runs under load; the Rail file then the
// TaskList file in one process, 121 failures in 121 runs.
//
// This hook runs before each file's own `beforeEach`, so a test that seeds
// storage in its own setup or body is unaffected.
beforeEach(() => {
  localStorage.clear();
});

// mt#4130: make a React render throw visible. Without this, React 18's
// unmount-the-root response plus tests/setup.ts's silent console mock turn a
// thrown TypeError into a blank container and a missing-element assertion —
// indistinguishable from "the data never arrived". Registered here rather than
// in tests/setup.ts because that file is a GLOBAL preload; this one is loaded
// only by `test:components`, which is the population that renders React.
installReactRenderErrorCapture();
