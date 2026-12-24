---
name: log-errors-with-cause
description: "Log a caught error with the error that caused it, not with its message alone. Applies whenever an agent writes or changes code that catches an error and writes it to a log."
metadata:
  minsky:
    guidance:
      - kind: rule
        name: code-style
        file: .minsky/rules/code-style.mdc
        quote: "a caught error logged as `err.message` should use `getLoggableErrorSummary`, keeping `.cause`"
    checks:
      - kind: eslint
        entry: loggable-error-summary
        file: eslint-rules/prefer-loggable-error-summary.js
        run: "ESLint rule custom/prefer-loggable-error-summary, set to error in eslint.config.js and switched off there for tests/fixtures and for the lint rules' own folder; `bun run lint` reports it."
    tests:
      - eslint-rules/prefer-loggable-error-summary.test.js
    coverage: "partial: the lint rule reports two code shapes, `e instanceof Error ? e.message : String(e)` and a call of getErrorMessage, when the value is written inside a catch block or a promise rejection handler into the arguments of a logger call such as log.warn or console.error, also when it stands inside a template string or an object there; it does not see a bare `err.message`, a `String(err)` or the error itself in a template string, a value that is first stored in a variable, or that stands inside a function written within the logger call, a call whose method is not one of error, warn, info, debug, log, fatal and trace, such as log.cli, log.cliError, log.cliWarn or log.systemDebug, a logger whose name holds neither log nor console, an error handled outside a catch block or a rejection handler, a file that is neither .ts nor .js, such as a .tsx file, or the files under tests/fixtures and eslint-rules, where the rule is off."
---

# Log errors with their cause

This file points; it does not hold the rule. The sentence an agent reads is in the rule file named in the header.

**Intent:** A wrapped error, such as one from the database driver, carries the real failure on its cause. A log line made from the message alone records the wrapper, sometimes with the whole statement and its values, and nothing that says what went wrong. The behavior matters each time code catches an error and logs it.

**What a reviewer looks for:** A log line written in a catch block shows the chain of causes, cut to a readable length. An error that is thrown again keeps its cause and is not cut.

**How it is enforced:** One lint rule, named under `checks`. It knows two ways of writing the message and reports them only where they go straight into a logger call: the `coverage` line says what it leaves out.

**How we know:** The test file named under `tests` tests the lint rule. Nothing was measured: no run is recorded here that shows how often agents follow the guidance.

**Failure modes:** The message alone in a log line around a database call; the same value stored in a variable first, which the rule does not see; an error cut short where it is thrown again.
