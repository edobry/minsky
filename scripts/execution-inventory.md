# Compare the December 2026 Bun audit with its file inventory

From a checkout containing Git revision `2232f859dbbe4c16ab93514953180e9ce5d63be6`,
pass the 21 December audit's data directory. The script writes JSON to stdout.
It took about one second locally with Bun 1.5.0. No tests or services are started.

```sh
bun --no-env-file scripts/execution-inventory.ts "$AUDIT/data" > inventory.json
jq '.files[] | select(.state != "observed") | del(.cases)' inventory.json
jq '.absent | group_by(.kind) | map({kind: .[0].kind, count: length})' inventory.json
```

Use only this snapshot. The suite mapping comes from the routes and areas in
files.csv, including the isolated MCP and Cockpit components suites. The audit's
empty-file diagnosis and the reviewer flag settings are recorded inputs.
A default reviewer run omits the marker integration. Its six cases require Docker
and both RUN_INTEGRATION_TESTS=1 and RUN_TESTCONTAINER_TESTS=1.

Each bun-cases.csv observation belongs to one suite and attributed path.
For the 14 symbol-free hook cases, reported_file identifies the identity importer.
For the four pool cases, source points to the shared definition inside the wrapper's
record. Keep enabled replays distinct from default runs. Do not sum those rows
as unique tests. The eight lint fixture rows sit in unmatched. Check excluded for
manual or external paths outside the comparison. Unnamed cleanup failures stay
separate from named cases. Check zeroExpectations for missing prerequisites and
external assertions. A RuleTester registration can pass without a Bun expectation.

The report checks reviewer counts of zero and six, plus 12 per OAuth variant.
Unknown routes stop the comparison. The countsMatch field checks selected counts.
Exact repeated rows set complete to false even when counts agree. The duplicates
array gives zero-based positions in bun-cases.csv after the header. Nine ESLint
pairs match exactly in this snapshot. They may represent distinct registrations
with identical output. Inspect the definitions before concluding a case was lost.
It does not prove success or detect two jointly truncated exports, offsetting
nonidentical substitutions, or a missing process footer. Append `--incomplete` when the source run
was interrupted. This suppresses empty-file conclusions. The order comparison
quotes Audit.md. Seed 20261221 alone left order unchanged. With randomization
enabled the audit verified a changed sequence. Only the failure survives in
alternate-cases.csv, alongside the normal and shifted clock controls. The report
cannot reconstruct the permutation.

The TypeScript parser separates erased declarations and explicit forwarding
modules from other candidates among the 633 absent paths in coverage.csv.
A forwarding module can load code. Imports may be erased. Child processes may
write separate or no coverage. All absent paths retain unknown coverage.
