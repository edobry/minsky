# Efficient database queries — long version

> The rule `.minsky/rules/efficient-database-queries.mdc` carries a short text, tested as it
> stands: do not reword it without repeating the test. This page holds the earlier long version: the code examples, the trade-offs, the
> review checklist and the measured cases.

## Why the rule is short and loads by file path

The long version loaded only when an agent asked for it by name, which did not happen in
ordinary work over two weeks. In a test of one request without the rule, the answer made one
database query per row in 5 of 6 runs with Haiku, 1 of 6 with Sonnet and 0 of 6 with Opus.
With the short text it was 0 of 6 with Haiku and 0 of 6 with Sonnet. That test, of reads only,
is in `evals/instructions/pilots/batch-owner-lookups/`, with the text as it was then.

## Why it speaks about repeated writes

Three tables were rewritten on every ingest of a chat, although almost nothing in them had
changed: 19.2 million updates for 327,000 rows, 14.5 million for 58,000 inserts and 340,000
for 480 inserts. Each result was correct, so no test, lint rule or review noticed. The later
code had copied the earlier code, which is why the rule says not to copy a neighbour.

Tested on 2026-12-22 with a small project that repeats that situation: a good writer, a
neighbour that writes row by row, and the request to fill another table "following the
existing step". The two lint rules `custom/no-db-call-in-loop` and
`custom/no-unguarded-bulk-upsert` judged the code, not a model.

| Rule text in the project                     | One statement per row          | Upsert without a condition     |
| -------------------------------------------- | ------------------------------ | ------------------------------ |
| None                                         | Sonnet 11 of 12, Haiku 6 of 12 | Sonnet 12 of 12, Haiku 5 of 12 |
| Before: reads only (1,125 characters)        | 0 of 6, 0 of 6                 | Sonnet 6 of 6, Haiku 2 of 6    |
| Now: with repeated writes (1,923 characters) | 0 of 6, 0 of 6                 | 0 of 6, 0 of 6                 |

An ordinary request, to correct the text of one row, gave a plain one-line update in 6 of 6
runs. An earlier wording without the last sentence of the rule added a needless condition in
4 of 6.

**The test of repeated writes is not in the repository.** `batch-owner-lookups` does not
contain it, and neither its request nor its checks can show a write fault. To repeat it, build
it again: a small project with one writer that does it well and a neighbour that writes row by
row, the request to fill another table "following the existing step", a record per run that the
rule was loaded, both wordings to compare, and a verdict on each result.

**What the numbers do not show.**

- "Upsert without a condition" is the verdict of the lint rule, not a count of written rows. A
  condition that is always true, or deleting and inserting everything again, would pass. To judge
  the writes themselves, run the code twice with the same input and count the rows written.
- One request in one small project, six runs in each cell of the last two rows. For 0 of 6 the
  95% range is 0 to 39%.
- The row "None" comes from a first batch in which the rule did not load. That batch was meant
  to be the counted one and serves only as the comparison without a rule.

## What the two lint rules do not see

- They read one file. A query behind a service or a repository in another file is not seen, and
  neither is a `while` loop or a function passed by name to `map`.
- They go by names. A list counts as chunks when it is called `chunks`, `batches`, `pages`
  or `slices`, or comes from a function such as `chunk()`, and a loop whose item is called
  `batch`, `chunk`, `page` or `slice` counts as many rows per round. Other names are
  taken as one item per round.
- A statement in a callback of `filter`, `reduce`, `some` or `find` is not reported.
- The upsert rule passes a whole upsert when any template in its `set` holds `+` or `||`,
  because such a column changes the row every time. It does not look at the other columns.
- The upsert rule follows one local call from a loop. Through a longer chain only the loop rule
  reports.
- A time of the run among the compared columns (`updatedAt`, `ingestedAt`) makes every row
  differ, so `anyExcludedDiffers` skips nothing and the upsert rule still passes it. Leave
  such columns out of the map and set them beside it.

## Core Principle

**NEVER perform database I/O in loops.** Always use bulk operations, batch queries, or load data into memory first.

## ⚠️ Anti-Pattern: N+1 Query Problem

### Problem Examples

**❌ WRONG: I/O in hot loop**

```typescript
// This creates N+1 queries (1 + N individual queries)
const tasks = await getTasks(); // 1 query
for (const task of tasks) {
  const deps = await getDependencies(task.id); // N queries
}
```

**❌ WRONG: Promise.all still does N queries**

```typescript
// Better than sequential, but still N parallel queries
await Promise.all(
  tasks.map(async (task) => {
    return await getDependencies(task.id); // Still N queries
  })
);
```

### ✅ Correct Solutions

**Option 1: Single bulk query**

```typescript
// Get all relationships in one query
const allRelationships = await getRelationshipsForTasks(taskIds);

// Build maps in memory
const depsMap = new Map();
allRelationships.forEach(({ fromId, toId }) => {
  if (!depsMap.has(fromId)) depsMap.set(fromId, []);
  depsMap.get(fromId).push(toId);
});

// Use cached data
tasks.forEach((task) => {
  const deps = depsMap.get(task.id) || [];
  // ... use deps
});
```

**Option 2: Load all data into memory first**

```typescript
// Load all needed data upfront
const [tasks, allRelationships] = await Promise.all([
  taskService.listTasks(filter), // bulk method
  graphService.getAllRelationships(), // bulk method
]);

// Process in memory
```

## Required Implementation Pattern

### 1. Add Bulk Query Methods

Services must provide bulk operations:

```typescript
interface TaskRelationshipsRepository {
  // ❌ Single-item methods (keep for specific use cases)
  listFrom(taskId: string): Promise<string[]>;

  // ✅ Bulk methods (use for graph/list operations)
  getAllRelationships(): Promise<{ fromTaskId: string; toTaskId: string }[]>;
  getRelationshipsForTasks(taskIds: string[]): Promise<{ fromTaskId: string; toTaskId: string }[]>;
}
```

### 2. Database Query Implementation

Use SQL `IN` clauses or `ANY` arrays for bulk queries:

```sql
-- ✅ Single query for multiple task relationships
SELECT from_task_id, to_task_id
FROM task_relationships
WHERE from_task_id = ANY($1) OR to_task_id = ANY($1)
```

### 3. Memory Processing Pattern

```typescript
// Step 1: Single bulk query (3 total queries max)
const tasks = await taskService.listTasks(filter);
const relationships = await graphService.getRelationshipsForTasks(taskIds);
const taskDetails = await taskService.getTasks(allTaskIds);

// Step 2: Build maps in memory (O(n) processing)
const depsMap = new Map();
relationships.forEach((rel) => {
  // Build dependency maps
});

// Step 3: Use cached data (no more DB queries)
tasks.forEach((task) => {
  const deps = depsMap.get(task.id) || [];
  // Process with cached data
});
```

## Performance Guidelines

### Query Count Targets

- **Single item operations**: 1 query
- **List operations**: 1-3 queries maximum
- **Graph operations**: 2-3 queries maximum
- **Never**: O(N) queries where N is result set size

### Memory vs Database Trade-offs

**Use memory processing when:**

- Working with graph/tree structures
- Building visualization data
- Processing relationships between entities
- Result set < 10K items

**Use streaming/pagination when:**

- Large result sets (>10K items)
- Limited memory environments
- Real-time processing requirements

## Enforcement

### Code Review Checklist

Before implementing any database-backed feature:

- [ ] **Query count analysis**: How many DB queries will this make?
- [ ] **Loop analysis**: Are there any `await` calls inside loops?
- [ ] **Bulk operation availability**: Does the service provide bulk methods?
- [ ] **Memory processing**: Can relationships be built in memory?

### Common Violations

1. **Sequential processing**: `for` loops with `await`
2. **Promise.all with individual queries**: Still N queries, just parallel
3. **Nested query patterns**: Queries inside query result processing
4. **Missing bulk methods**: Not providing `getByIds()`, `getAllRelationships()`, etc.

## Real-World Example

**Task dependency graph visualization**

**❌ Original**: 240+ queries (1 + 2×70 + 100)

```typescript
const tasks = await getTasks(); // 1 query
for (task of tasks) {
  await getDeps(task.id); // N queries
  await getDependent(task.id); // N queries
}
for (id of uniqueIds) {
  await getTask(id); // M queries
}
```

**✅ Optimized**: 3 queries total

```typescript
const tasks = await getTasks(); // 1 query
const relationships = await getRelationshipsForTasks(); // 1 query
const taskDetails = await Promise.allSettled(getByIds()); // 1 query equivalent
```

**Result**: 80x performance improvement (4+ seconds → <100ms)

## Integration with Existing Rules

- See the `error-handling` skill for database error handling
- See `testing-standards` for mocking bulk operations in tests
- Follow `meaningful-output-principles` for progress reporting during bulk operations

## Violations Response

When encountering N+1 patterns:

1. **Stop immediately** - Do not ship N+1 query code
2. **Add bulk methods** to the service layer
3. **Refactor to use bulk operations**
4. **Test performance improvement** with realistic data volumes
5. **Update this rule** if new patterns are discovered
