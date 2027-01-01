# Check whether an Ask answer led to work

Run this report from a Minsky workspace for the project you want to inspect. It reads one consistent snapshot and prints JSON. It does not change Asks, create tasks or run a schedule. The command stops if project resolution fails, automatic migrations are enabled or a query exceeds 10,000 rows.

```sh
bun scripts/asks-follow-through.ts --sample 20
```

## Start with the unanswered work

Read `asStored`. Only closed or responded decisions and approvals with a readable direct operator answer qualify. An open parent keeps an answer out of the review. A finished parent, an absent parent reference or a confirmed missing parent qualifies it for the following checks.

| Field                 | What to check                                                                                                                                       |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `noOpenCitation`      | No open task in this project names the Ask in its title or spec. This is the literal list of uncited answers.                                       |
| `citedOnly`           | An open task mentions the Ask. Check whether it actually carries out the answer. An audit or a rejected proposal can also mention it.               |
| `reviewQueue`         | References from both lists above, in answer order. Investigate them before deciding that work is missing.                                           |
| `owned`               | The reviewer named an open task that cites the answer. Check delivery separately.                                                                   |
| `unresolvedParents`   | The parent’s status or project could not be verified. Investigate privately. These answers are outside both lists and the sample.                   |
| `ambiguousReferences` | A shortened UUID matched multiple Asks in this project. Use the full UUID or the exact Ask number. The ambiguous reference counts for none of them. |

The sample draws from the uncited list, spreading selections over time and across both kinds. It is a review aid. It cannot estimate the fraction of all answers that lack follow-through. Check `counts.openTasksWithoutSpec` and the exclusion counts before drawing conclusions. A missing spec leaves only the title available to search. An agent’s account of a reply needs confirmation at its source.

## Verify an owner

Read the original question, choice and every note together in the private record. A note may narrow permission, add a question or call for a separate fix. Look for a delivered result, a still-open task that assigns the remaining work, or a dated reason why nothing remains due. Check with the responsible agent when evidence is missing. Do not ask the operator again or reuse a one-time approval.

Once you have verified that a task owns an answer, run the comparison. Replace `<answer>` with the Ask number and `<task>` with the task number, both from the same project.

```sh
bun scripts/asks-follow-through.ts --sample 20 --owner 'ask#<answer>=mt#<task>' --omit-task 'mt#<task>'
```

The owner argument records the reviewer’s judgment for this run only. It requires an eligible answer and an open task that names it. Repeat the flag for other verified pairs. The omission flag compares the same snapshot in memory. It removes no task from Minsky.

Check that `asStored.owned` contains the answer and that `withOmission.reviewQueue` brings it back. If another open task mentions it, it returns in `withOmission.citedOnly`. If the owner was the sole reference, it returns in `withOmission.noOpenCitation`. A refused owner in the comparison is expected when that owner was deliberately omitted. A refused owner in the original data or an unknown omission makes the command exit unsuccessfully. Check the IDs and current task state before relying on the result.
