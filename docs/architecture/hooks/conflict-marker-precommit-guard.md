# Conflict-marker pre-commit check

Blocks a staged file that carries git's line-anchored conflict markers (`<{7}`, `={7}`, `>{7}`).

- **Posture:** blocks the commit.
- **Override:** `MINSKY_SKIP_CONFLICT_MARKER_CHECK=1`.
- **Source:** `src/hooks/conflict-marker-detector.ts`.

## Behavior

- Unlike several sibling pre-commit steps it does NOT skip `src/generated/**`: that is where the
  originating corruption hid.
- An open or close marker fires alone (measured: zero such lines repo-wide).
- A bare separator needs a corroborating marker, because a 7-character Markdown setext underline
  is otherwise indistinguishable.
- In Markdown-family files an isolated marker inside a fenced block is exempt, so docs can quote
  one. A COMPLETE block fires even when fenced.
