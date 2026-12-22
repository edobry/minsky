# Where code goes in the domain package

- Group functions and types by what they work on (tasks, sessions, config), not by kind (`utils`, `helpers`). If several utility files serve one domain, merge them. Utilities do not depend on commands.
- Each domain has one file that owns its shared types; do not define the same type elsewhere. When you change such a type, update every implementation and import before any other change.
- **Testable design (mt#3632).** Do not import a collaborator (a DB client, HTTP client, filesystem call, subprocess, clock or random) directly into a domain function: take it as a parameter or constructor argument. If a test can only watch a module by patching an import (`spyOn`), move the decision into a function that returns the result. Pattern: `testing-standards.mdc` §Testable Design.
