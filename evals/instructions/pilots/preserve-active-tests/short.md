## Keep tests active

Never skip a test (`.skip()`, `test.todo()`), use a placeholder assertion such as `expect(true).toBe(true)`, comment out an assertion, or write a dummy test. Every test must pass or be deleted, but never delete application tests to make a failure go away. A test is a verification contract.

Delete a test file only if it tests a test utility (with the user's explicit approval) or is redundant and was consolidated elsewhere. First check what it tests, why it cannot be fixed and what coverage is lost, and get the user to say the tests are not needed.

For a failing test, in this order: fix the code; resolve merge conflicts properly (read both sides, keep both intents and coverage); update tests for an intentional API change; disable specific cases temporarily with clear documentation; consider deletion only after discussing it with the user, with a written reason.
