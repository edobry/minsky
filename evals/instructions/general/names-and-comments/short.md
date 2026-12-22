# Names and comments say what the code does

**Names.** Say what the code does or works on, not how good it is. Never use `robust`, `enhanced`, `smart`, `advanced`, `improved`, `better`, `optimized` or `comprehensive` in a function or variable name. Write `processFileWithRetry`, not `robustFileProcessor`; `validateDataWithSchema`, not `enhancedDataValidator`.

**Comments.** Say why, or name behaviour a reader would not expect (`// Returns null when the user lacks permission: intended, not an error`). Do not describe the change you just made (`// This was simplified after refactoring`, `// All operations now work in main workspace`), do not praise the code (`// Robust implementation`), and do not repeat what the code says. If in doubt, leave the comment out.

In a review, flag a name that uses one of these words and ask for another.
