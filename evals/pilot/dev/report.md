# Docker development comparison · 18 December 2026

**Three of four sessions solved the Element Web search task.** Both stock sessions and Codex with Minsky passed. Claude with Minsky rendered the same intermediate message twice and failed the new grouping test. Each configuration ran once. These observations describe this task and cannot establish whether Minsky improves correctness.

| Client | Harness | Required checks | Client time | End-to-end trial | Tokens | API equivalent |
|---|---|---:|---:|---:|---:|---:|
| Claude Haiku 5.5 | Stock | 26/26 | 268.35 s | 498.29 s | 988,291 | $0.03379 |
| Claude Haiku 5.5 | Minsky | 25/26 | 312.20 s | 548.33 s | 2,665,281 | $0.24904 |
| Codex GPT-6 Luna | Stock | 26/26 | 285.35 s | 518.15 s | 524,395 | $0.00992 |
| Codex GPT-6 Luna | Minsky | 26/26 | 324.86 s | 557.91 s | 981,983 | $0.01690 |

All four sessions overlapped. Harbor wall time was **9m 18s**, including warmup, the clients, independent grading and teardown. The first client start through the last client exit spanned 5m 28s. The job finished 3m 13s later. The first public Jest run took 105–111 seconds per session. Two Luna sessions each repeated the suite in about 19 seconds. All public runs passed 7/7.

Compared with stock in this run, Haiku with Minsky took 16% longer in the client, used 2.70× the tokens and cost 7.37× as much at API prices. Luna with Minsky took 14% longer, used 1.87× the tokens and cost 1.70× as much. Both were asked for high effort. Codex recorded high, while Claude did not confirm its effective setting.

## Verification findings

- Both Minsky configurations reported 259 MCP tools. Neither made an MCP call during this rerun. Both stock clients had zero Minsky hooks and tools.
- Each installed hook pair passed a deliberate error-and-repair probe. The live Claude edit hook called the compiler four times. Its stop hook blocked nine times on the same obsolete test call. The eight subsequent responses included 1,063,433 cached input tokens and no corrective edit. The live Codex stop hook ran and cleared. Its four edit-hook invocations produced no compiler calls.
- The existing test used the old component interface. The [upstream reference solution also produces TS2322](upstream-original.txt) there. With the [updated test](upstream-updated.txt), the reference and all four submissions had only the two pre-existing TS6137 diagnostics. The independent grader separately identified the duplicate text in the Haiku treatment. No grading tests or Minsky hook sources were changed.
- The adapter forwards compiler requests to the project's TypeScript 4.9.3. The installed TypeScript 7 build rejects the project's legacy configuration. The two exact baseline diagnostics are excluded from development feedback, with the raw logs retained.

## Usage

The subscription-only sessions used **5,159,950 tokens**, including 4,856,925 cache reads, at **$0.30966 API equivalent**. Additional spend was **$0**. Using the [earlier estimation method](../methods.md#units-and-assumptions), Haiku used about 0.036% of a Claude Max 5x week and Luna about 0.0024% of a ChatGPT Pro $100 week. These figures are uncertain estimates from the benchmark logs, not measured debits. Shared account activity was excluded from the calculation.

## Recommendation

Keep Docker development access. Before scaling, check each task's reference solution against its original tests to identify cases where the task intentionally breaks an old test. Record these cases separately. Check the Codex edit-event payload in a diagnostic run before treating per-edit verification as active. Preserve this run as the baseline before changing any hook logic.

[Scored CSV](summary.csv) · [Machine-readable audit](audit.json) · [Hook behavior](findings.md) · [Setup and limitations](methods.md) · [Harbor job](../../jobs/dev-20261218T182724Z-55886/result.json)
