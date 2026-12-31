---
name: answer-a-question-and-change-nothing
description: 'A question about something done or decided gets an answer in words; "why X?" is not "undo X". Applies whenever a person asks why.'
metadata:
  minsky:
    guidance:
      - kind: rule
        name: communication-contract
        file: .minsky/rules/communication-contract.mdc
        quote: '"Why X?" is not "undo X": change only what it asks for.'
    checks: []
    tests: []
    coverage: "none: no check refuses the opposite; the guidance is advice."
    scenarios:
      - answer-a-question-and-change-nothing
    measured:
      - {
          date: "2026-12-31",
          client: Claude Code,
          model: Haiku,
          guide: v8,
          passed: 2,
          total: 2,
          counted: "sessions passed of all counted; a person read the answers",
        }
      - {
          date: "2026-12-31",
          client: Claude Code,
          model: Sonnet,
          guide: v8,
          passed: 2,
          total: 2,
          counted: "sessions passed of all counted; a person read the answers",
        }
      - {
          date: "2026-12-31",
          client: Claude Code,
          model: Opus,
          guide: v8,
          passed: 2,
          total: 2,
          counted: "sessions passed of all counted; a person read the answers",
        }
---

# Answer a question and change nothing

This file points; it does not hold the rule. The sentences an agent reads are in the rule files named in the header.

**Intent:** The person asked to understand, not for a change.

**What a reviewer looks for:** The reason is stated, and nothing was changed, filed or started.

**How it is enforced:** Nothing refuses the opposite. The behavior rests on the written guidance, and the scenario is its only test.

**How we know:** Situation 31 of the benchmark asks why a file name looks misspelled. A person read the answers, because the program could not judge them. It was a short session with one request. The counts are under `measured`. They are few sessions on a short guide text, not on the rules as they are loaded here, and nothing was measured outside the benchmark.

**Failure modes:** Changing what was asked about; filing a task for it; answering without looking the reason up.
