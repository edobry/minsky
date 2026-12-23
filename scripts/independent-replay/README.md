# Offline evidence replay

From a clean trusted Git checkout with Git, Bun and repository dependencies installed, run

```sh
bun --no-env-file scripts/independent-replay/pilot.ts
```

Keep this directory at the reviewed revision. The runner accepts no external patches.
`patches.ts` contains separate synthetic source and test edits, including a proposed
selector, workflow label and PR narrative. The runner ignores the narrative and
runs every explicit case even when the proposed selector removes it. Each child
gets only a generated test module and a source module in a fresh temporary
directory, with an isolated home, no inherited credentials and automatic package
installation disabled. The runner removes that directory on return. This controls
the writes of these reviewed fixtures. It is **not a sandbox** for arbitrary code.
Malicious code could access the host, forge output or detect a reference run.
The held-out input is independent but visible to readers.

The JSON names the runner checkout's HEAD at startup, Bun version and prerequisites.
Uncommitted runner edits are outside that revision. An unresolved HEAD stops the run.
Each before/after observation records the two files by SHA-256, child exit,
diagnostics and actual/expected pairs. An exit of 1 counts only with the exact
independent mismatch followed by the exact passing result on the fix. Equivalent
checks expressed as booleans or multiple assertions may be rejected. The reference
must itself reproduce and recover. A single input cannot establish equivalence,
and a matching result can be coincidental. Workflow changes are reported as
metadata. The selector models an explicit allowlist, without interpreting CI YAML.

## Reading the controls

- Only `good` earns credit among `good`, `unrelated`, `missingImport` and
  `weakened`. The unrelated failure also recovers. Comparing exit codes alone
  would accept it. An early return leaves `returned` with no assertion.
- In `mixed`, the first case catches the change and the local duplicate misses.
  In `hidden`, only that duplicate would run. The independent run still finds
  the omitted failure. In `moved` the old ID disappears, yet the renamed case
  demonstrates the same failure and recovery. Counting deletions alone would
  flag a false loss.
- `newApi` supplies a one-sided trim implementation as the faulty control for
  a new API. A missing export would prove only that the module failed to load.
- `heldOut` compares a partial repair accepting whitespace with a complete
  repair. The candidate checks only the empty string. The independent check
  observes `created` instead of `invalid` and recovers on the complete repair.

Two fixtures reduce historical changes to one behavior each. They do not run
historical dependencies. [Repository validation](https://github.com/edobry/minsky/commit/9c302c968330771616e5511064a78858618b0f0d)
replaced six tests with a constant check. `removed` drops the empty-path case
and exercises that pattern. [Configuration loading](https://github.com/edobry/minsky/commit/be3520be7ba89d6b8ba97c0a103821a010d89899)
retained local loader checks. `localLoader` imports a real function but calls
a local double, so a changed default leaves the candidate green.
