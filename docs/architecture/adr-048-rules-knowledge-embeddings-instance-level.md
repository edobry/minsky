# ADR-048: `rules_embeddings` and `knowledge_embeddings` stay Minsky-instance-level

## Status

**Accepted** — 2026-09-04. Decided by the principal (option: _"Ratify the split as
recommended"_), closing a disposition pending since the 2026-07-20 investigation.
Supersedes two rows of the Phase 1.4 classification table of the project-identity work (§Supersedes).

## Decision (read this first)

**Neither `rules_embeddings` nor `knowledge_embeddings` gets a `project_id`. Knowledge is
reclassified not-applicable-by-design and is finished. Rules remain project-scoped in PRINCIPLE
but are gated behind a named trigger, not built.**

Consequences of accepting:

1. **`knowledge_embeddings` is closed**, not deferred — it joins `tool_embeddings` and
   `principal_corpus_embeddings` as instance-level by design. No follow-up is owed.
2. **`rules_embeddings` keeps a real, unfixed defect**, deliberately: `rules search` / `rules
similar` query the entire shared table with no workspace restriction today.
3. **Nothing is built speculatively.** No project param is threaded through `indexRule`,
   `searchByText`, or the rules CLI/MCP commands.
4. **A concrete trigger reopens it** (§The trigger), and the interim fix's shape is recorded
   along with the constraint that nearly broke it.
5. **The Phase 1.4 classification's "needs-scoping in principle; fix deferred" is retired** for
   both tables — the phrase is not a live gap.

> **Note, 2026-12-22:** `rules search`, the workspace-rules context component and rule
> suggestions no longer read `rules_embeddings`; they search the rule files of the workspace
> directly, so they cannot return another project's rules. Consequence 2 above and the first
> finding under §Rules describe the read path as it was. `rules index-embeddings` and `indexRule`
> are removed, so nothing writes or reads the table now. That search also never reached the table:
> it was built on a stand-in persistence provider that gave it an empty in-memory store.

## Context: what the Phase 1.4 classification left open

Phase 1.4 of the "Minsky beyond Minsky" project-identity work (RFC
`37a937f0-3cb4-81ed-9a08-fbdeebd8845d`) classified every embeddings table. Six were settled. Two —
`rules_embeddings` and `knowledge_embeddings` — were marked **"Needs-scoping in principle; fix
deferred"** and handed to a follow-up, because unlike transcripts (which had a `cwd` signal captured at
ingest) neither service has any project-awareness anywhere in its write or read path. Scoping them
would mean inventing plumbing, which is design work rather than audit cleanup.

That phrase left an open gap in an Accepted classification table with no disposition. This ADR
closes it.

**The RFC's committed Phase 1 does not cover these tables.** Phase 1 adds a `project_id` FK to **tasks**, **sessions**, **asks** and formalizes the existing
nullable `memories.project_id`. Rules, tools and knowledge are absent from that set, so declining
to scope them is consistent with the roadmap rather than a departure from it.

## Knowledge: not applicable by design

Three independent reasons, any one of which would be sufficient:

**1. The collision that motivated the classification cannot occur.** `document_id` is not a
Minsky-issued key. It is a composite of source name, externally-issued
document id, and chunk index:

```
minsky-design:33a937f0-3cb4-8119-9bbd-e69f3fc63de4:0
```

The middle component is a Notion page UUID — globally unique by construction, independent of how
many projects Minsky serves — and the `sourceName` prefix disambiguates further. Two projects
indexing the same document produce the same id because it IS the same document, which is
deduplication working, not interleaving.

**2. Knowledge sources are operator-configured, not project-configured.** `KnowledgeService.sync`
reads `config.knowledgeBases` from `getConfiguration()` — a process-global singleton. There is no
per-served-project knowledge-base list to scope BY, and inventing one would be a product decision
about what knowledge is, not a scoping fix.

**3. It matches the posture already ratified for the principal corpus.** The Phase 1.4
classification marked `principal_corpus_embeddings` not-applicable-by-design on exactly this reasoning: the corpus spans
all of one principal's projects, and scoping it would be a regression. Knowledge corpora are
principal-scoped in the same sense.

**Reclassification:** `knowledge_embeddings` → **not-applicable-by-design**.

## Rules: real in principle, gated in practice

Rules genuinely differ from knowledge. They are authored and versioned per repo in
`.minsky/rules`, so two served projects CAN define divergent rules under the same slug. The
classification was right. Building the fix now would still be wrong, per
`decision-defaults.mdc §Build vs buy`'s speculative-build argument: no collision has occurred,
because Minsky serves one project.

**Two findings recorded here because they are live facts, not hypotheses**, and because whoever
reopens this will need them:

- **The rules read path is completely unfiltered today.**
  `packages/domain/src/rules/rule-similarity-service.ts:80` maps
  `response.items.map((i) => ({ id: i.id, score: i.score }))` and passes no `filters` to
  `core.search({ queryText, limit })`. `rules search` and `rules similar` therefore query the whole
  shared `rules_embeddings` table with zero workspace restriction. Tools do the same
  (`tool-similarity-service.ts:112`, `:122`), which is harmless there because the tool catalog is
  genuinely instance-wide.
- **Slug collision is the guaranteed default on onboarding a second project.**
  `packages/domain/src/init.ts` scaffolds rules on every `minsky init` from a fixed shipped set, so
  a second project starts with the same slugs by construction. Content-hash skip-if-unchanged keeps
  identical copies harmless; the moment one project CUSTOMIZES a shared-slug rule, the shared table
  starts serving one project's rule text to the other, silently.

  The scaffolded set is the package-resident corpus
  (`packages/domain/src/rules/corpus/*.mdc`: 18 rules, 5 `base` and 13 `opinionated`), selected
  by `selectScaffoldableRules` (`packages/domain/src/rules/corpus.ts`), which emits the tier
  defaults (base and opinionated), and written by `packages/domain/src/init/rule-corpus-scaffold.ts`.
  The scaffolded slugs are fixed and identical across projects — `key-workflows`,
  `minsky-session-workflow`, `operational-safety-dry-run-first`,
  `task-status-workflow-protocol` — so collision is the default rather than the exception. The
  13 opinionated rules are declinable per project, and a project that customizes one of the
  shared slugs is precisely the trigger case. This ADR's decision does not add `project_id` or
  filter the read path.

## The trigger

Stated in two steps, because the precondition is not currently met and a one-step reading produces
a false negative.

1. **Precondition — `minsky init` has been run in a second repo**, creating a `.minsky/rules`
   directory with the scaffolded template set. Until then there is no collision surface at all.
2. **Trigger — once that holds, any same-slug rule whose CONTENT diverges** from this repo's
   version.

**Why the two steps matter.** When this ADR was accepted, the one other repo in this operator's
working set (`raycast`) had **no `.minsky/rules` directory** — `minsky init` had never been run
there. A reader
who checks it for divergence finds none, and would be reading an absence as a clean signal. The
directory is not undiverged; it does not exist.

Re-run that check against whatever repos are in the working set at the time, rather than against a
path recorded here. An absolute path would pin this ADR to one machine and go stale the moment the
working set changes — leaving the trigger unverifiable exactly when someone needs to verify it.

**This ADR is the trigger's home.** No other tracking list owns the check. Re-open by filing a
task that cites this ADR.

## The interim fix, and the constraint that nearly broke it

When the trigger fires, the cheap fix is **a project tag in `rules_embeddings.metadata` plus a
search-time filter** — the column already exists and `PostgresVectorStorage` already supports
`filters`. That is far smaller than mirroring ADR-021's full project_id/scope-resolver plumbing.

**Read this before implementing it.** pgvector applies a `WHERE` filter
AFTER the HNSW index scan, and the scan yields only `hnsw.ef_search` candidates (default 40) — so a
selective filter silently returns fewer rows than `LIMIT` asked for, non-monotonically (10 of 20
requested at ~12.7% selectivity, 7 of 20 at ~6%). `rules_embeddings` held 71 rows when this was written, against that
40-candidate default, so a filter at roughly half selectivity would leave ~20 rows for a page that
asked for more. **The interim fix above is exactly that construction.**

The shared filtered path (`PostgresVectorStorage`) defuses it by issuing
`SET LOCAL hnsw.iterative_scan = strict_order`, so the fix is safe as written. Do not re-derive the filter outside that
path.

## Supersedes

The Phase 1.4 classification table of the project-identity work, two rows, both previously
**"Needs-scoping in principle; fix deferred"**:

| Table                  | Was                                      | Now                                                |
| ---------------------- | ---------------------------------------- | -------------------------------------------------- |
| `knowledge_embeddings` | Needs-scoping in principle; fix deferred | **Not applicable, by design**                      |
| `rules_embeddings`     | Needs-scoping in principle; fix deferred | **Deferred behind a named trigger** (§The trigger) |

The other six rows are unchanged. The classification's separately-recorded gap — that
`TaskSimilarityService.similarToTask()` and `MemoryService.similar()` did not enforce project
scoping despite tasks and memories being covered-transitively — is **not** addressed here, and is
**already closed**: the fix shipped on 2026-07-20, before this ADR was written. Nothing remains
owed on it.

## What would reopen this

- **Rules:** the two-step trigger above.
- **Knowledge:** a knowledge source whose document ids are Minsky-issued rather than
  externally-issued, or a per-served-project `knowledgeBases` list. Either would break a premise
  this decision rests on.
- **Neither:** Minsky merely serving a second project. That is the precondition for the rules
  trigger, not the trigger itself, and it changes nothing about knowledge.

## Cross-references

ADR-021 (project-scoping resolution model — _Proposed_; governs HOW scope resolves for entities
already scoped, not WHETHER a table should be) · RFC `37a937f0-3cb4-81ed-9a08-fbdeebd8845d`
("Minsky beyond Minsky", the governing record; its Phase 1 entity set is disjoint from this
one).
