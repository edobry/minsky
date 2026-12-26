# Check a workspace with the lint command

Run `bun src/cli.ts tools validate lint` from a Minsky checkout. Add `--workspace <directory>` to check a particular directory or `--task <id>` to use a task's workspace.

For scripts, check the command's own exit code. A passing lint verdict exits zero. Warnings alone leave that verdict unchanged. The repository's stricter checks still apply before shipping.

A failed verdict exits nonzero. Check the rule counts for lint findings. A diagnostic marked `ESLINT_RUNNER` indicates that the tool itself failed. A command error can also exit nonzero before producing a report.

The CLI prints the verdict and counts. For a structured response, call `validate_lint` over MCP and check the returned status and diagnostic. A timeout leaves the outcome unknown.
