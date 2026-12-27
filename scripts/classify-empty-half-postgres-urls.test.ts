/**
 * mt#4965 — tests for the empty-half-Postgres-URL classifier.
 *
 * Every fixture below is SYNTHETIC. None is a credential, and the file is
 * covered by `.gitleaks.toml`'s `.*\.test\.ts` path allowlist, so the widened
 * `database-url-credentials` rule (mt#4963) does not fire on it.
 *
 * The classifier is a pure function of a string, which is why these tests need
 * no database and no patching — the sweep's IO lives in `main()` behind an
 * `import.meta.main` guard.
 */

import { describe, test, expect } from "bun:test";
import {
  classifySecret,
  cleanStored,
  cleanText,
  decideOutcome,
  describeFailure,
  readOptions,
  scanText,
  splitIntoPortions,
  tallyDistinct,
  entropy,
  caseMix,
  whyRefused,
  type SessionMatch,
  type Verdict,
} from "./classify-empty-half-postgres-urls";
import { scrubText } from "@minsky/domain/transcripts/credential-scrubber";

/**
 * A NON-placeholder host, so these cases exercise the secret half rather than
 * the host rule. The first draft used `db.internal.example.net` and every case
 * that relied on it silently classified `synthetic` — `example.net` is a
 * reserved example domain, so the host rule was firing and the secret was never
 * being scored at all. Five tests failed for one fixture reason.
 */
const CTX = "postgresql://:X@prod-db-7f2a.internal:5432/minsky";

/** A credential-shaped fixture. Synthetic; reused so it is not a magic string. */
const REAL_SHAPED = "aB3xK9mQ7pL2vN4t";

/** Hosts that name this machine or a container on it, where the live database can run. */
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]", "db", "macbook.local"];

describe("classifySecret", () => {
  describe("synthetic — placeholder vocabulary", () => {
    for (const word of ["password", "pass", "secret", "hunter2", "changeme", "fakepassword"]) {
      test(`"${word}" is a placeholder, not a credential`, () => {
        expect(classifySecret(word, CTX)).toBe("synthetic");
      });
    }
  });

  describe("synthetic — an example HOST makes the whole URL an example", () => {
    // Docs and specs write a realistic-looking secret against example.com. The
    // secret half alone would score as real-shaped; the host is what settles it,
    // because these names are reserved and no database can answer on them.
    for (const host of [
      `postgresql://:${REAL_SHAPED}@db.example.com:5432/db`,
      `postgresql://:${REAL_SHAPED}@db.example.invalid:5432/db`,
    ]) {
      test(`example host wins over a high-entropy secret: ${host.split("@")[1]}`, () => {
        expect(classifySecret(REAL_SHAPED, host)).toBe("synthetic");
      });
    }
  });

  // mt#5918: these expected "synthetic" until the live database moved to
  // 127.0.0.1. Since then a local address can hold a real password.
  describe("a LOCAL host does not make the URL an example", () => {
    for (const host of LOCAL_HOSTS) {
      test(`an unknown password on ${host} is real-shaped`, () => {
        const url = `postgresql://:${REAL_SHAPED}@${host}:55432/minsky`;
        expect(classifySecret(REAL_SHAPED, url)).toBe("real-shaped");
      });

      test(`a known example password on ${host} is still synthetic`, () => {
        for (const known of ["password", "postgres", "hunter2", "test", "aB3xK9mQ7pL2"]) {
          const url = `postgresql://:${known}@${host}:5432/dev`;
          expect(classifySecret(known, url)).toBe("synthetic");
        }
      });
    }
  });

  describe("synthetic — template markers", () => {
    for (const tpl of [
      "<password>",
      "${DB_PASSWORD}",
      "{password}",
      "$MINSKY_LOCAL_DB_PASSWORD",
      "***",
      "[REDACTED]",
    ]) {
      test(`"${tpl}" is a template, not a value`, () => {
        expect(classifySecret(tpl, CTX)).toBe("synthetic");
      });
    }
  });

  describe("real-shaped — the population that warrants escalation", () => {
    test("mixed-case alphanumeric of credential length", () => {
      expect(classifySecret(REAL_SHAPED, CTX)).toBe("real-shaped");
    });

    test("high-entropy base64-ish string", () => {
      expect(classifySecret("k3J8vQ2mZ9pX7wR4tY6uI1oP", CTX)).toBe("real-shaped");
    });

    // The verdict name is deliberately `real-shaped`, not `real`: the
    // discriminators did not fire, which is weaker than proof. The test asserts
    // the classification, not a claim about the world.
    test("a real-shaped verdict is a classification, not a proof of realness", () => {
      const v = classifySecret(REAL_SHAPED, CTX);
      expect(v).toBe("real-shaped");
      expect(["synthetic", "real-shaped", "undecidable"]).toContain(v);
    });
  });

  describe("undecidable — too short to discriminate", () => {
    test("a short non-placeholder string is not forced into either bucket", () => {
      expect(classifySecret("aB3x", CTX)).toBe("undecidable");
    });
  });

  describe("the placeholder-host rule matches a WHOLE host, not a prefix", () => {
    // Regression for the `\b` this replaced: the bare `db` alternative used to
    // match the start of a real hostname, so a genuine production database
    // classified as `synthetic`. That is the false-safe direction — the one
    // that would quietly drop a real credential out of the escalation set.
    for (const host of [
      `postgresql://:${REAL_SHAPED}@db.internal:5432/minsky`,
      `postgresql://:${REAL_SHAPED}@db.production.company.com:5432/minsky`,
      `postgresql://:${REAL_SHAPED}@hostname.company.com:5432/minsky`,
    ]) {
      test(`a real host whose name STARTS with a placeholder word is not synthetic: ${host.split("@")[1]}`, () => {
        expect(classifySecret(REAL_SHAPED, host)).not.toBe("synthetic");
      });
    }
  });

  describe("the uncertain direction defaults toward treating it as sensitive", () => {
    // A false `synthetic` on a real credential is the expensive error, so
    // anything not demonstrably a placeholder must NOT land in `synthetic`.
    test("an unrecognized long mixed-case string never classifies as synthetic", () => {
      expect(classifySecret("Zq7Lm2Xv9Kd4Rt8w", CTX)).not.toBe("synthetic");
    });
  });
});

/**
 * PR #3621 R1 (BLOCKING) — the regression that matters most in this file.
 *
 * The `classifySecret` tests above pass a FULL URL as `surroundingContext`. The
 * sweep did not: its regex stopped at the `@`, so it passed a fragment with no
 * host, and the placeholder-host rule was unreachable in every real scan. Both
 * sides were internally consistent and jointly wrong, and no amount of testing
 * `classifySecret` could have found it — the disagreement was BETWEEN the test
 * and the caller.
 *
 * So these exercise `scanText`, which is what the sweep actually calls, on the
 * raw text it actually sees. A test that constructs the classifier's argument
 * by hand cannot catch an argument-construction bug.
 */
describe("scanText — the caller's own path", () => {
  test("an example-host URL classifies synthetic THROUGH the scan, not just the classifier", () => {
    const matches = scanText(
      `DATABASE_URL="postgresql://:${REAL_SHAPED}@db.example.com:5432/mydb"`
    );
    expect(matches).toHaveLength(1);
    expect(matches[0]?.verdict).toBe("synthetic");
  });

  // mt#5918: the three made-up addresses from the task's acceptance test.
  test("local with an unknown password is real-shaped, username present or not", () => {
    for (const host of LOCAL_HOSTS) {
      for (const user of ["", "minsky"]) {
        const matches = scanText(
          `connect to postgresql://${user}:${REAL_SHAPED}@${host}:55432/minsky`
        );
        expect(matches.map((m) => m.verdict)).toEqual(["real-shaped"]);
      }
    }
  });

  test("local with a known example password is synthetic", () => {
    const matches = scanText("postgresql://postgres:postgres@127.0.0.1:5432/dev");
    expect(matches.map((m) => m.verdict)).toEqual(["synthetic"]);
  });

  test("remote with a username and a password is real-shaped", () => {
    const matches = scanText(
      `postgresql://minsky:${REAL_SHAPED}@prod-db-7f2a.internal:5432/minsky`
    );
    expect(matches.map((m) => m.verdict)).toEqual(["real-shaped"]);
  });

  test("a real host still reaches real-shaped through the scan", () => {
    const matches = scanText(`postgresql://:${REAL_SHAPED}@prod-db-7f2a.internal:5432/minsky`);
    expect(matches).toHaveLength(1);
    expect(matches[0]?.verdict).toBe("real-shaped");
  });

  test("finds the empty-PASSWORD form as well as the empty-username one", () => {
    const matches = scanText(
      "a postgresql://:aB3xK9mQ7pL2@prod-a.internal/db b postgresql://someuser:@prod-b.internal/db"
    );
    expect(matches).toHaveLength(2);
  });

  test("a credential-less URL produces no match at all", () => {
    expect(scanText("postgresql://prod-db.internal:5432/minsky")).toHaveLength(0);
  });

  test("a port is not read as a password when an e-mail address follows in the same JSON", () => {
    const line = JSON.stringify({ url: "postgresql://localhost:5432/dev", to: "a@b.example" });
    expect(scanText(line)).toHaveLength(0);
    expect(scanText(line.replace("/dev", ""))).toHaveLength(0);
  });

  test("an already redacted URL is not counted", () => {
    const { text } = scrubText(`postgresql://minsky:${REAL_SHAPED}@127.0.0.1:55432/minsky`);
    expect(scanText(text)).toHaveLength(0);
  });

  test("marks a password on a local host, and only that", () => {
    const isLocal = (url: string) => scanText(url).map((m) => m.localPassword);
    for (const host of [...LOCAL_HOSTS, "127.0.1.1", "host.docker.internal", "minsky-audit-pg"]) {
      expect(isLocal(`postgresql://minsky:${REAL_SHAPED}@${host}:55432/minsky`)).toEqual([true]);
      expect(isLocal(`see \`postgresql://:${REAL_SHAPED}@${host}\`.`)).toEqual([true]);
    }
    for (const host of ["prod-db-7f2a.internal", "db.example.com", "localhost.example.com"]) {
      expect(isLocal(`postgresql://minsky:${REAL_SHAPED}@${host}:5432/minsky`)).toEqual([false]);
    }
    expect(isLocal("postgresql://minsky:@localhost:5432/minsky")).toEqual([false]);
  });

  test("every match carries a correlator and never the value", () => {
    const secret = REAL_SHAPED;
    const matches = scanText(`postgresql://:${secret}@prod-db-7f2a.internal:5432/minsky`);
    expect(matches[0]?.correlator).toMatch(/^[0-9a-f]{12}$/);
    expect(matches[0]?.correlator).not.toContain(secret);
  });
});

describe("tallyDistinct", () => {
  const match = (sessionId: string, correlator: string, verdict: Verdict): SessionMatch => ({
    sessionId,
    correlator,
    verdict,
    localPassword: true,
  });

  test("counts a secret once per conversation, however many surfaces repeat it", () => {
    const tally = tallyDistinct([
      match("s1", "a", "real-shaped"),
      match("s1", "a", "real-shaped"),
      match("s2", "a", "real-shaped"),
      match("s1", "b", "undecidable"),
    ]);
    expect(tally).toEqual({ synthetic: 0, "real-shaped": 2, undecidable: 1 });
  });

  test("the most serious verdict wins, in either order", () => {
    const example = match("s1", "a", "synthetic");
    const unsettled = match("s1", "a", "undecidable");
    expect(tallyDistinct([example, unsettled]).undecidable).toBe(1);
    expect(tallyDistinct([unsettled, example]).undecidable).toBe(1);
  });
});

describe("decideOutcome", () => {
  test("escalates when anything is real-shaped, regardless of the rest", () => {
    expect(decideOutcome(1, 0)).toBe("escalate");
    expect(decideOutcome(1, 99)).toBe("escalate");
  });

  // The case this function was extracted for. The first version of the script
  // printed "nothing to re-scrub / no operator action is indicated" whenever
  // real-shaped was 0 — while the live run had 62 undecidable matches. That is
  // a clean bill of health the evidence did not support, and it is silent, so
  // nothing downstream would have questioned it.
  test("does NOT report clean when real-shaped is 0 but matches are undecidable", () => {
    expect(decideOutcome(0, 62)).toBe("inconclusive");
    expect(decideOutcome(0, 1)).toBe("inconclusive");
  });

  test("clean requires BOTH zero real-shaped and zero undecidable", () => {
    expect(decideOutcome(0, 0)).toBe("clean");
  });

  test("a place that was not read is not clean either", () => {
    expect(decideOutcome(0, 0, 1)).toBe("inconclusive");
  });
});

const MARKER = "[REDACTED:postgres-url-credentials:postgres…]";
const REAL_ADDRESS = `postgresql://minsky:${REAL_SHAPED}@127.0.0.1:55432`;

/**
 * What `scrubText` wrote before mt#5981 for a second address that followed the first
 * without a space or a path between them. Chats stored then still hold this text.
 */
const EARLIER_LEFTOVER = `${MARKER}//minsky:${REAL_SHAPED}@127.0.0.1:55432`;

// mt#5945: what the script counts, it must also be able to clean.
describe("cleanText", () => {
  test("replaces the address and keeps its path and the words around it", () => {
    expect(cleanText(`before ${REAL_ADDRESS}/minsky after`)).toBe(`before ${MARKER}/minsky after`);
  });

  test("leaves nothing to count in any form that is counted", () => {
    for (const text of [
      `postgresql://:${REAL_SHAPED}@prod-db-7f2a.internal/db`,
      `postgresql://${REAL_SHAPED}:@prod-db-7f2a.internal/db`,
      // No host: `scrubText` does not match these.
      `postgresql://:${REAL_SHAPED}@`,
      `postgresql://minsky:${REAL_SHAPED}@/minsky`,
      `"postgresql://minsky:${REAL_SHAPED}@"`,
      "postgresql://postgres:postgres@127.0.0.1:5432/dev",
      `${REAL_ADDRESS}/a?from=${REAL_ADDRESS}`,
      `${REAL_ADDRESS},${REAL_ADDRESS}`,
      `postgresql://:${REAL_ADDRESS}@db`,
    ]) {
      expect(scanText(text).length).toBeGreaterThan(0);
      const clean = cleanText(text);
      expect(scanText(clean)).toEqual([]);
      expect(clean).not.toContain(REAL_SHAPED);
    }
  });

  test("writes the marker that new chat lines get", () => {
    const text = `see ${REAL_ADDRESS}/minsky now`;
    expect(cleanText(text)).toBe(scrubText(text).text);
  });

  test("keeps the path, unless it may hold a part of the password", () => {
    expect(cleanText(`postgresql://minsky:${REAL_SHAPED}@db/a?b=c`)).toBe(`${MARKER}/a?b=c`);
    expect(cleanText(`postgresql://minsky:first@x/${REAL_SHAPED}@db/a`)).toBe(MARKER);
  });

  test("counts and cleans what the scrubber leaves of a second address", () => {
    // Compact JSON in a tool result, stored the way new chat lines are.
    const inner = JSON.stringify({ a: "postgresql://u:first@db-a", b: REAL_ADDRESS });
    expect(scrubText(inner).text).not.toContain(REAL_SHAPED);
    const text = `{"a":"${EARLIER_LEFTOVER}"}`;
    expect(scanText(text).map((match) => match.verdict)).toEqual(["real-shaped"]);
    expect(cleanText(text)).not.toContain(REAL_SHAPED);
    expect(scanText(cleanText(text))).toEqual([]);
  });

  test("counts and judges every address of a list by itself", () => {
    const example = "postgresql://postgres:postgres@db.example.com:5432";
    const list = [example, REAL_ADDRESS, example, REAL_ADDRESS].join(",");
    const verdicts = (text: string) => scanText(text).map((match) => match.verdict);
    expect(verdicts(list)).toEqual(["synthetic", "real-shaped", "synthetic", "real-shaped"]);
    expect(scrubText(list).text).not.toContain(REAL_SHAPED);
    // The earlier scrubber took the first and the third, and left the other two.
    const text = [EARLIER_LEFTOVER, EARLIER_LEFTOVER].join(",");
    expect(verdicts(text)).toEqual(["real-shaped", "real-shaped"]);
    for (const dirty of [list, text]) {
      expect(verdicts(cleanText(dirty))).toEqual([]);
      expect(cleanText(dirty)).not.toContain(REAL_SHAPED);
    }
  });

  test("does not touch text without an address", () => {
    const text = `postgres at postgresql://localhost:5432/dev, mail a@b.example, ${REAL_SHAPED}`;
    expect(cleanText(text)).toBe(text);
  });
});

describe("cleanStored with JSON", () => {
  /** The spacing that Postgres prints: a space after the colon and the comma. */
  const stored = (json: string) => cleanStored(json, "json");

  test("an address at the end of a string does not take the closing quote with it", () => {
    const { matches, clean } = stored(`{"a": "${REAL_ADDRESS}", "b": "kept"}`);
    expect(matches).toHaveLength(1);
    expect(JSON.parse(clean)).toEqual({ a: MARKER, b: "kept" });
  });

  test("copies everything that is not an address as it is", () => {
    const rest = String.raw`"n": 12345678901234567890.10, "s": "a \"b\" \\", "u": "\u00e9\n"`;
    expect(stored(`{${rest}, "a": "${REAL_ADDRESS}", ${rest}}`).clean).toBe(
      `{${rest}, "a": "${MARKER}", ${rest}}`
    );
    expect(stored(`{${rest}}`)).toEqual({ matches: [], clean: `{${rest}}` });
  });

  test("reads through quotes and backslashes in front of an address", () => {
    const value = { a: `\\"${REAL_ADDRESS}\\`, b: JSON.stringify({ url: REAL_ADDRESS }) };
    const { matches, clean } = stored(JSON.stringify(value));
    expect(matches).toHaveLength(2);
    expect(JSON.parse(clean).a).toBe(`\\"${MARKER}\\`);
    expect(scanText(clean)).toEqual([]);
  });

  test("two addresses used as keys stay two keys", () => {
    const { clean } = stored(`{"${REAL_ADDRESS}/a": 1, "${REAL_ADDRESS}/a?": 2, "${MARKER}": 3}`);
    expect(Object.values(JSON.parse(clean))).toEqual([1, 2, 3]);
    expect(clean).not.toContain(REAL_SHAPED);
  });
});

describe("splitIntoPortions", () => {
  const split = (...bytes: number[]) =>
    splitIntoPortions(
      bytes.map((size, i) => ({ key: [i], bytes: size })),
      10
    ).map((portion) => portion.flat());

  test("fills a portion up to the limit, and not beyond it", () => {
    expect(split(4, 6, 1, 9, 1)).toEqual([[0, 1], [2, 3], [4]]);
  });

  test("a row above the limit is read alone", () => {
    expect(split(3, 50, 3, 3)).toEqual([[0], [1], [2, 3]]);
  });

  test("no rows, no portion", () => {
    expect(split()).toEqual([]);
  });
});

describe("--execute on a live database", () => {
  const TARGET = "127.0.0.1:55432/minsky";
  const LIVE = "its server is not marked as a throwaway";

  test("needs a second flag that names exactly this database", () => {
    expect(whyRefused(LIVE, TARGET, undefined)).toContain(LIVE);
    for (const other of ["", "minsky", "127.0.0.1:55432", "127.0.0.1:55433/minsky"]) {
      expect(whyRefused(LIVE, TARGET, other)).not.toBeNull();
    }
    expect(whyRefused(LIVE, TARGET, TARGET)).toBeNull();
  });

  test("a throwaway needs no name, but a wrong name still stops the run", () => {
    expect(whyRefused(null, TARGET, undefined)).toBeNull();
    expect(whyRefused(null, TARGET, "127.0.0.1:1/other")).not.toBeNull();
  });
});

describe("readOptions", () => {
  test("changes nothing unless told to", () => {
    expect(readOptions([]).execute).toBe(false);
  });

  test("rejects a mistyped flag, a missing value and a date that is none", () => {
    for (const argv of [["--excute"], ["execute"], ["--live-database"], ["--exclude-after", "x"]]) {
      expect(() => readOptions(argv)).toThrow();
    }
  });
});

describe("describeFailure", () => {
  test("names the kind and the code, never the message", () => {
    const error = Object.assign(new Error(`invalid input: ${REAL_ADDRESS}`), { code: "22P02" });
    expect(describeFailure(error)).toBe("Error 22P02");
  });

  test("leaves out a name or code that is more than a plain word", () => {
    expect(describeFailure({ name: REAL_ADDRESS, code: REAL_ADDRESS })).toBe("unknown error");
    expect(describeFailure(undefined)).toBe("unknown error");
    expect(describeFailure(REAL_ADDRESS)).toBe("unknown error");
  });
});

describe("entropy", () => {
  test("returns 0 for the empty string rather than NaN", () => {
    expect(entropy("")).toBe(0);
  });

  test("a single repeated character carries no information", () => {
    expect(entropy("aaaaaaaa")).toBe(0);
  });

  test("a mixed string scores above a repeated one", () => {
    expect(entropy("aB3xK9mQ")).toBeGreaterThan(entropy("aaaaaaaa"));
  });
});

describe("caseMix", () => {
  test("true only when lower, upper AND digit are all present", () => {
    expect(caseMix("aB3")).toBe(true);
    expect(caseMix("ab3")).toBe(false);
    expect(caseMix("aB")).toBe(false);
    expect(caseMix("AB3")).toBe(false);
  });
});
