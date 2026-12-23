# A second look at past reviews (December 2026)

This folder is the record of one measurement: merged pull requests of this repository were reviewed
again by `claude-opus-5-6`, offline, and a sample of the blocking findings was then checked against
the code. Nothing was posted on any pull request.

**Do not edit the data.** The files under `results/` and `checks/` are raw model output, stored as it
came. It records what a model said on a date, not a claim the repository makes. Where it is wrong or
contradicts itself, that is part of the measurement. Rewriting it would fabricate the record.

## How the sample was drawn

`scripts/draw.py` drew once, with seed 6069, at random from the merged pull requests, grouped by the
model that had reviewed each one first. Never draw again: a second draw would change the sample. The
full draw planned more reviews than were run. Only the changes first reviewed by `gpt-6.2-sol` and
`gpt-6.1-terra` were finished, once each. The other groups stay where they were when the run was
narrowed.

`scripts/draw-findings.py` drew once, with seed 6069, 100 blocking findings of the second look: 50
from changes first reviewed by sol and 50 by terra. Never draw again.

## Unpack first

The data is in `data.tar.gz`. Before running any script, unpack it in this folder:

```
tar -xzf data.tar.gz
```

The archive is 2,195,901 bytes. Its sha256 is
`30686d79376651bb22387f4c29ff6b57c58bf40409a35e8ea66945b4d86e89de`.

It is an archive because the record is raw output that scripts read: as 879 text files it would be
reviewed and scanned line by line as if it were source. The unpacked files are listed in
`.gitignore`; do not commit them.

## Files

`scripts/` is stored as it is. The other paths below are inside the archive.

| Path                   | What it is                                                                 |
| ---------------------- | -------------------------------------------------------------------------- |
| `pulls.tsv`            | Merged pull requests: number, merge commit, merge time, author, title.     |
| `models.txt`           | Per pull request: the reviewing model, month, number of reviews.           |
| `sample.json`          | The drawn sample. `reused` rows point to earlier reviews, `new` rows run.  |
| `results/`             | New reviews, one file per pull request and run: `<pr>-<run>.json`.         |
| `results/reused/`      | Earlier reviews that the sample reuses: `<name>/<pr>.json`.                |
| `sizes.json`           | Changed lines per merge commit.                                            |
| `findings-sample.json` | The 100 drawn findings.                                                    |
| `checks/`              | Checks of those findings: `<id>-full.json` and `<id>-claim.json`.          |
| `scripts/`             | The scripts that drew, ran and evaluated. Not linted; `.ts` typechecked.           |

There are 130 check files: 100 `full`, which were given the reporter's reasoning, and 30 `claim`,
which were given only the one-sentence claim.

## Changes to the raw output

10 review files were changed in 22 places by `scripts/mask-example-passwords.py`, which works on
example database URLs:

- under `results/`: `2378-1.json`, `3921-1.json`, `4000-1.json`, `4117-1.json`, `4422-1.json`,
  `4435-2.json`, `4439-1.json`
- under `results/reused/mt6020/`: `4319.json`, `4368.json`, `4369.json`

In 21 places the user and password part of a URL was removed, and `(userinfo removed)` stands where
it was. In one place, in `results/reused/mt6020/4368.json`, an `@` became `(at)`. What stands before
it is a postgres URL with an empty host part and a four-digit port, with no user and no password,
followed in the same run of text by a separate JSON field whose value is a short address containing
`@`. Nothing was hidden there. Every other data file is byte-identical to what the model returned.

## Print the figures

From this folder, after unpacking:

```
python3 -I scripts/figures.py
```

This one command runs `evaluate.py` (the second look) and `evaluate-checks.py` (the check of the
findings) and then prints the serious real faults left per merged pull request. It calls no model.
`evaluate.py` rewrites `sizes.json` on every run. It runs `git diff` only for a merge that is missing
from `sizes.json`, and a `git diff` that fails for such a merge is recorded as 0 lines.

The other scripts are how the data was made. `replay.mjs` and `check.mjs` call a model. They need
the environment variable `FROZEN`: the root of a frozen checkout of this repository whose reviewer
source is used. `run.ts` and `check-run.ts` also need a `reading.json` in this folder
(`{"percent": <used share of the weekly allowance>, "at": <time in milliseconds>}`), which is not
stored.

## Results of the second look

Share of merged pull requests in which the second look reported at least one blocking finding (95%
range).

| First reviewer               | Pull requests | Any blocking finding | In code, not documents | Findings per pull request | Same mix of sizes |
| ---------------------------- | ------------- | -------------------- | ---------------------- | ------------------------- | ----------------- |
| `gpt-5` (July to September)  | 105           | 96% (91-99)          | 88% (80-93)            | 2.64                      | 96%               |
| `gpt-6.2-sol`                | 208           | 55% (48-61)          | 45% (38-52)            | 0.96                      | 58%               |
| `gpt-6.1-terra`              | 210           | 61% (55-68)          | 51% (44-58)            | 1.26                      | 63%               |
| `claude-sonnet-4-6`          | 126           | 58% (49-66)          | 40% (32-49)            | 0.95                      | 56%               |
| `claude-opus-5-6`            | 33            | 64% (47-78)          | 58% (41-73)            | 1.00                      | 59%               |

By changed lines, sol and terra: up to 100 lines 11% and 20%, 100 to 300 lines 37% and 34%, 300 to
800 lines 56% and 72%, above 800 lines 91% and 92%. Two second looks at the same pull request gave
the same verdict in 83% of 71 pairs.

## Results of the check of the findings

100 blocking findings of the second look, checked against the code at the merge commit (95% range).

| Group                           | Checked | Real and serious | Real but minor | Real in all | Older than the change | False | Undecided |
| ------------------------------- | ------- | ---------------- | -------------- | ----------- | --------------------- | ----- | --------- |
| All                             | 100     | 30% (22-40)      | 63% (53-72)    | 93% (86-97) | 2                     | 3     | 2         |
| First reviewed by `gpt-6.2-sol` | 50      | 24% (14-37)      | 68% (54-79)    | 92%         | 1                     | 2     | 1         |
| First reviewed by `gpt-6.1-terra` | 50    | 36% (24-50)      | 58% (44-71)    | 94%         | 1                     | 1     | 1         |

- By place: 70 findings were in code (29 serious, 35 minor), 30 in documents (1 serious, 28 minor).
- By kind, serious and minor: logic 15 and 13, a test or check that cannot fail 5 and 4, lost data 3
  and 0, error handling 3 and 5, concurrency 2 and 0, a wrong document or comment 1 and 37, settings
  or deploy 1 and 1, other 0 and 2, performance 0 and 1.
- The second check with the claim alone gave the same verdict in 29 of 30 pairs (one serious became
  minor).
- Serious real faults left per merged pull request (findings per pull request times the serious
  share): sol about 0.23, terra about 0.45. With the ranges of the shares alone: 0.14 to 0.36 and
  0.30 to 0.63. They overlap slightly, so this is a hint, not a shown difference.

## Limits

- The checker is the same model as the reporter (`claude-opus-5-6`), so both can be wrong the same
  way. Three verdicts were read against the code by hand, and the facts held in all three.
- The split between serious and minor is the checker's judgment.
- Only two groups were checked: sol and terra. The findings on changes first reviewed by `gpt-5`,
  `claude-sonnet-4-6` and `claude-opus-5-6` were not.
- Pull request 4028 is left out: its diff is too large for a review.
- The unadjusted shares stand beside each other for five models although the groups differ.
- `claude-opus-5-6` has only 2, 4 and 10 pull requests in three of its size groups.
- Kinds of changes were not a group in the draw.

## What is missing to use these as benchmark rows

Turning these cases into rows of `ground-truth-v1.jsonl` is not done here. What is missing:

- No code-context window around each finding. The corpus rows carry plus and minus 80 lines.
- The labels are a model's verdicts (REAL-SERIOUS, REAL-MINOR, PRE-EXISTING, FALSE, UNDECIDED), not
  the corpus's outcome labels, and no mapping between the two exists.
- No row ids in the corpus's form.
- Only 100 findings carry a verdict. The other findings of the 744 reviews carry none.
- No judge panel and no human label.

This record was made for the task that ordered this measurement.
