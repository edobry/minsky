# Output for users

Every line of output must help the user reach their goal. If it does not help them decide, act, find a fault or check what they expected, remove it. Eugene, on a line in the GitHub status: "what exactly is the point of 'Token source: configuration system'".

- Show the current state and the next step, not how the program got there. Decision logic and explanations of the system belong in `--help` or the docs.
- Do not say a thing twice, do not announce what the user can already see (`Verbose mode enabled`), and do not add lines to look complete.
- An error says what went wrong and what to do: `GitHub token not found. Set GITHUB_TOKEN or add to config file`.
- `--verbose` adds what helps to find a fault (timings, configuration paths, error details), not more words.
- Use the user's words: `Task Storage`, not `Backend`.
- Hide credentials: `******************** (hidden)`. Where one came from may be shown when it helps: `GitHub (env)`.
- Build the whole text in the command's `outputFormatter`. Do not use `console.log`.
