# What the hook traces show

## An obsolete test call caused a real diagnostic

The search task asks agents to switch the input to `SearchResultTile` from one search result to a timeline and the indexes of its matching events. An original test still constructs the component with `searchResult`. The grading patch replaces that call. The agents could edit production files only, and could see the original tests. They had no access to the grading patch.

Both Haiku solutions removed the old prop. Both Luna solutions kept a compatibility path for it. All four sessions ran the seven public RoomSearchView tests successfully. Those tests do not exercise the conflicting call in the separate SearchResultTile test file. On the original checkout, both Haiku patches introduced TS2322 at that call. Both Luna patches finished without new diagnostics. After all clients exited, a separate [replay of each production patch with the upstream test patch](grader-types.json) left only the two original TS6137 diagnostics for every solution. The benchmark grader was unchanged.

## Minsky

The [control probe](verified.log) verified that the installed Claude and Codex hooks could each identify a deliberate type error, emit the block decision and allow the corrected code through. A hook returning success by itself does not prove that a compiler ran.

**Claude.** Four live edit hooks ran the compiler. The stop hook reported the obsolete test call nine times. Eight subsequent model responses acknowledged the unresolved issue without changing the files. Haiku treated the restriction on editing tests as a reason to ask for input. The CLI ultimately exited successfully even though the diagnostic remained. Deduplicating assistant messages by ID and checking the sum against the CLI's session usage shows 1,063,433 cache-read tokens after the first stop feedback, about 40% of this session's total tokens. Those are cached input tokens, not generated output or a 40% share of cost.

**Codex.** Four live edit-hook processes exited successfully, but none invoked the Docker compiler. The stop hook ran the compiler once and cleared. The edit script expects a single file path and can return early without one. The live input payload was not captured, so the precise reason for the missing checks remains unconfirmed. Manual Docker checks worked in both Codex sessions. Each fixed a type mismatch before grading.

Both Minsky sessions discovered 259 tools. Tool discovery is distinct from invoking an MCP tool. Neither session invoked one in this rerun. The two stock sessions had no Minsky tools or hooks.

## Implications for the next run

Keep the current harness and the independent grader unchanged for baseline measurements. Record hook launches, actual compiler calls and stop feedback separately. Capture the names and shapes of Codex file-change fields in a diagnostic run before relying on automatic edit checks. During offline task selection, check whether the reference solution itself conflicts with original tests that the grader replaces. Flag such tasks separately and keep hidden test content out of agent checkouts. Avoid interpreting a type mismatch in one of those old tests as proof that a submitted solution fails the task.
