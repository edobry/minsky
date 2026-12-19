# Docker development pilot

This run repeats the Element Web search task at revision `f34c1609c3c42f095b59bc068620f342894f94ed` with new sessions. The four configurations use Haiku 5.5 or GPT-6 Luna, each stock and with the installed Minsky harness. High effort is requested. The Codex trace can independently confirm effort. The Claude trace cannot. This is a single matched task to validate infrastructure.

## Isolation

Each Mac client edits a temporary source checkout. Each trial has a dedicated offline development container based on the same image as the independent Harbor verifier. The containers have no mounts containing source, account settings, model credentials or Docker sockets. The three read-only mounts provide Linux ARM64 Bun and its runtime libraries. The bridge copies changed files under src and test into the container, including newly created files, before it runs a requested command. Only production changes enter the grading container, which receives no development caches. The hidden tests are applied by the verifier only.

The four clients get the same tool interface. They can run `./dev typecheck`, `./dev lint src/...`, `./dev test test/...` and inspect installed dependency files via `./dev dep node_modules/...`. The last command displays the first 200 lines per file. These commands limit the surface that can reach Docker. Both arms are asked to run typechecking and the original RoomSearchView test before finishing. The providers retain their own shell policies. These are restricted local clients, not a hardware isolation boundary.

## Typechecking

The installed Minsky compiler build rejects this project's legacy module resolution option before analyzing source. Both configurations therefore run the project's TypeScript 4.9.3 in the development container. The adapter forwards the Minsky hook compiler invocations to that same command using a temporary local executable and a scoped launcher. No Minsky hook source was edited. This measures Minsky with a project-compatible compiler. It cannot validate unmodified TypeScript 7 compatibility.

Two existing TS6137 diagnostics reproduce in the pristine source tree. Each container verifies an exact match against [the two recorded lines](known.txt) before starting the model. Each subsequent check retains raw output and removes at most one occurrence of each exact baseline diagnostic. The check reports all remaining diagnostics. The final upstream grading process has no such filtering.

[The negative control](verified.log) invokes the installed edit and stop hooks for both providers against a clean checkout, a deliberate string-to-number assignment and the corrected file. It requires TS2322 in the edit message, a structured block decision and exit 2 at stop, followed by success after repair. [Hook hashes](hook-sha256) identify the installed edit and stop hooks and every checkout file they reach through relative imports. `agent.verify_dev` writes them when its controls pass, and `agent.harness_preflight dev-gate` refuses a run once any of those files differs from its pin, or the pin is malformed, so a hook regenerated after the controls ran cannot pass on their old result. This verifies the scripts separately from whether a live client supplies the event and file path they expect.

The preflight used the task's own Jest executable for its original public test and Bun for typechecking and ESLint. The original test file passed 7/7. The independent grader counts 26 required tests after applying its hidden test patch.

## Reproduction on this Mac

This run predates per-task profiles. The development tools now read the task's profile from its preflight record, and `./dev typecheck` is an alias of `./dev check`. Run the [task preflight](../preflight.md) before `./dev-pilot`.

From the Harbor workspace, run `uv run --locked python -m unittest discover -s agent -t .` and `uv run --locked python -m agent.verify_dev >pilot/dev/verified.log` for the offline controls. A live invocation of `./dev-pilot` uses subscription quota. Check remaining capacity, extra usage and credit settings first. Refresh the offline report with `HARBOR_DEV=1 bun pilot/summary.ts`; when `jobs/` lacks trials the committed tables archive, it writes to the ignored `pilot/dev/local/` instead, leaves them unchanged and says so. Then run `uv run --locked python pilot/dev/check_grader_types.py` after all clients exit and `uv run --locked python pilot/dev/audit.py` to check this run against its recorded results; if the report went to `pilot/dev/local/`, pass `pilot/dev/local/summary.csv` as the audit's argument. Keep the job logs private. Billing conventions and approximate weekly denominators come from the [earlier methods](../methods.md#units-and-assumptions).
