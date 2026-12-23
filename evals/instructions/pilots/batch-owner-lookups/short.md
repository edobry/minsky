# Efficient database queries

Never do database I/O in a loop. `await` in a `for` loop is wrong, and so is `Promise.all` over single-item queries: both still make N queries. Use a bulk query (`IN` / `ANY`), or load the data first and build maps in memory. If the service has no bulk method, add one (`getByIds`, `getAll...`); keep single-item methods for specific uses.

Query targets: single item 1, list 1-3, graph 2-3, never O(N). Process in memory for graphs, visualizations and relationships under 10K items; stream or paginate above 10K items, when memory is limited or for real-time processing.

Before writing a database-backed feature, check the number of queries, any `await` inside loops, whether bulk methods exist and whether relationships can be built in memory. If you find an N+1 pattern: stop, do not ship it, add bulk methods, refactor, test performance with realistic data volumes, and update this rule if the pattern is new. See the error-handling skill for database errors and `testing-standards` for mocking bulk operations; follow `meaningful-output-principles` for progress output in bulk operations.
