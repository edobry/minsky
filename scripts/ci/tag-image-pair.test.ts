/**
 * `tag-image-pair.sh` against a stand-in for `docker`: a common tag exists only when every image
 * is in the registry. The stand-in has to be a real program, because the script starts it.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
// eslint-disable-next-line custom/no-real-fs-in-tests -- the script is a child process, which can only start a program that is on the disk
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
// eslint-disable-next-line custom/no-real-fs-in-tests -- mkdtempSync gives every test a folder of its own
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "tag-image-pair.sh");
const REVIEWER = "ghcr.io/edobry/minsky-reviewer";
const OPS = "ghcr.io/edobry/minsky";

/** Fails for every reference that contains $FAIL_ON, the first $FAIL_TIMES times. */
const FAKE_DOCKER = `#!/usr/bin/env bash
echo "$*" >> "$STATE/calls"
if [ -n "$FAIL_ON" ] && [[ "$*" == *"$FAIL_ON"* ]]; then
  echo x >> "$STATE/failures"
  if [ "$(wc -l < "$STATE/failures")" -le "$FAIL_TIMES" ]; then echo "not found"; exit 1; fi
fi
`;

let folder: string;
beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "tag-image-pair-"));
  await Bun.write(join(folder, "docker"), FAKE_DOCKER);
  chmodSync(join(folder, "docker"), 0o755);
});
afterEach(() => {
  // eslint-disable-next-line custom/no-real-fs-in-tests -- removes this test's own folder
  rmSync(folder, { recursive: true, force: true });
});

async function run(failOn = "", failTimes = 0) {
  const child = Bun.spawn([SCRIPT, "half-1", "main-1", REVIEWER, OPS], {
    env: {
      ...{ PATH: process.env.PATH, DOCKER_BIN: join(folder, "docker"), STATE: folder },
      ...{ TAG_PAIR_ATTEMPTS: "3", TAG_PAIR_BASE_DELAY: "0" },
      ...{ FAIL_ON: failOn, FAIL_TIMES: String(failTimes) },
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
  });
  const output = await new Response(child.stdout).text();
  const code = await child.exited;
  const calls = (await Bun.file(join(folder, "calls")).text()).trim().split("\n");
  return { code, output, calls, tagged: calls.filter((call) => call.includes(" create ")) };
}

test("both images are there: both get the common tag", async () => {
  const { code, output, tagged } = await run();
  expect(code).toBe(0);
  expect(output.trim().split("\n")).toEqual([`${REVIEWER}:main-1`, `${OPS}:main-1`]);
  expect(tagged).toHaveLength(2);
  expect(tagged[0]).toEndWith(
    `create --prefer-index=false --tag ${REVIEWER}:main-1 ${REVIEWER}:half-1`
  );
});

test.each([REVIEWER, OPS])(
  "%s is missing: no image gets the tag, and it is named",
  async (name) => {
    const { code, output, tagged } = await run(`${name}:half-1`, 99);
    expect(code).toBe(1);
    expect(tagged).toEqual([]);
    expect(output).toContain(`does not show this image: ${name}.`);
    // Docker's own answer, because a refused login looks the same from here.
    expect(output).toContain("not found");
  }
);

test.each([`inspect ${OPS}:half-1`, `--tag ${OPS}:main-1`])(
  "a registry that needs a moment is asked again: %s",
  async (question) => {
    const { code, output, calls } = await run(question, 2);
    expect(code).toBe(0);
    expect(output).toContain(`${OPS}:main-1`);
    // Two failures and the one that worked.
    expect(calls.filter((call) => call.includes(question))).toHaveLength(3);
  }
);

test("a tag that cannot be written is an error that names the image", async () => {
  const { code, output } = await run(`--tag ${OPS}:main-1`, 99);
  expect(code).toBe(1);
  expect(output).toContain(`${OPS} did not get the tag main-1`);
});
