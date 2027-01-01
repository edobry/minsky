---
name: error-handling
description: >-
  Error handling guidance: type-safe errors, structured error objects, graceful
  degradation, context preservation, resource cleanup, timeouts, and user-friendly
  error messages. Use when handling errors, designing error strategies, or implementing error recovery.
user-invocable: true
---

# Error Handling

Optionally name the operation or failure, e.g. `/error-handling API retries`.

## Handle the failure

- Check each operation. Handle every failure explicitly. Never swallow one. When safe, log the error and return a fallback that identifies what is unknown. Fix unresolved errors before proceeding or completing the task (`dont-ignore-errors`).
- A thrown value need not be an `Error`. Return structured errors in results and API responses. Include diagnostics for MCP. Use template literals for messages. Give specialized errors a name. Add operation and resource context on rethrow with `{ cause: err }`. Log `getLoggableErrorSummary(err)` and, when needed, `getErrorStack(err)`.
- Set timeouts for async work. Retry recoverable network failures. Release acquired resources in `finally`. Clear timeout timers whichever operation wins.

## Help the user recover

For CLI and visible MCP errors, bad input and actionable file or service failures, keep formatting consistent. Lead with the problem and immediate fix. Explain why when useful. Show relevant state next and technical details only in debug mode. Keep internal logs, developer errors and stack traces technical.

Give exact commands, alternatives where available, then the command to retry and help if needed. Test the commands before submitting. Match the detail to the reader.

- Show received and expected values, a valid example such as `mt#123` and how to list choices (`minsky tasks list`). For a missing workspace, offer automatic detection, an explicit ID or a task. List choices with `minsky session list`.
- Group changed paths by type with counts. For access errors identify the path, check permissions and explain how to correct them or use authorized access. For service errors name the service, check status and connectivity, and explain when to retry.

Use 🚫 problem, ✅ success, 📝 action, 📦 alternative, 💡 next step, 🔐 authentication, 🎯 missing requirement and ⚠️ warning.

**Authentication errors**:

```typescript
// AVOID
throw new Error("Git authentication failed. Check your credentials or SSH key.");

// PREFER
throw new MinskyError(
  `Git authentication failed.
For HTTPS, sign in again through your credential manager.
For SSH, check that your SSH agent has the key for this repository.
Then retry the operation.`
);
```
