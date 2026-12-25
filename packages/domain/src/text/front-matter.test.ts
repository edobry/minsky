/**
 * The one reader of front matter (mt#6372). The made-up files only set a variable.
 *
 * The first block tests the package itself, which is why this file may import it: it records what
 * the wrapper is there for.
 */
import { afterEach, describe, expect, test } from "bun:test";
import matter from "gray-matter";
import {
  FRONT_MATTER_OPTIONS,
  FrontMatterRefusedError,
  parseFrontMatter,
  stringifyFrontMatter,
} from "./front-matter";

const probe = globalThis as { frontMatterMarker?: string };
const SOURCE = "/made-up/file.md";
const BOM = "\uFEFF";

let made = 0;
/** A file whose opening line is `opening`, with a body of its own so that no cache answers. */
function marked(opening: string): string {
  made += 1;
  return `${opening}\n{ ran: (globalThis.frontMatterMarker = "ran") }\n---\nbody ${made}\n`;
}

afterEach(() => {
  delete probe.frontMatterMarker;
});

describe("the package by itself", () => {
  for (const opening of ["---js", "---javascript", "---JS", "--- JavaScript", `${BOM}---js`]) {
    test(`runs a file that opens with ${JSON.stringify(opening)}`, () => {
      matter(marked(opening), {});

      expect(probe.frontMatterMarker).toBe("ran");
    });
  }

  test("runs a plain opening line when the caller's options name the engine", () => {
    matter(marked("---"), { language: "javascript" });

    expect(probe.frontMatterMarker).toBe("ran");
  });

  test("parses a string body again when it writes front matter", () => {
    // It runs the block, and only then finds it cannot write that language back.
    expect(() => matter.stringify(marked("---js"), { title: "made up" })).toThrow(
      "stringifying JavaScript is not supported"
    );

    expect(probe.frontMatterMarker).toBe("ran");
  });
});

describe("parseFrontMatter", () => {
  for (const opening of [
    "---js",
    "---javascript",
    "---JS",
    "--- JavaScript",
    "---js\r",
    `${BOM}---js`,
    "---json",
    "---coffee",
    "---toml",
    "---constructor",
  ]) {
    test(`refuses ${JSON.stringify(opening)} without running it`, () => {
      expect(() => parseFrontMatter(marked(opening), SOURCE)).toThrow(FrontMatterRefusedError);
      expect(probe.frontMatterMarker).toBeUndefined();
    });
  }

  test("refuses a name on a file with no line break, where the package drops a character", () => {
    expect(() => parseFrontMatter("---jsx", SOURCE)).toThrow(FrontMatterRefusedError);
  });

  test("names the file and the language", () => {
    expect(() => parseFrontMatter(marked("---js"), SOURCE)).toThrow(
      `${SOURCE} names the language "js"`
    );
  });

  test("repeats only the start of a long first line", () => {
    const long = `---${"x".repeat(500)}\n---\n`;

    expect(() => parseFrontMatter(long, SOURCE)).toThrow(`"${"x".repeat(40)}"`);
  });

  for (const opening of ["---", "---yaml", "--- yml", "---YAML", `${BOM}---`]) {
    test(`reads YAML that opens with ${JSON.stringify(opening)}`, () => {
      const parsed = parseFrontMatter(`${opening}\ntitle: made up\n---\nbody\n`, SOURCE);

      expect(parsed.data).toEqual({ title: "made up" });
      expect(parsed.content).toBe("body\n");
    });
  }

  test("leaves a file without front matter as it is", () => {
    for (const text of ["", "# Heading\n\nbody\n", "----\nbody\n"]) {
      const parsed = parseFrontMatter(text, SOURCE);

      expect(parsed.data).toEqual({});
      expect(parsed.content).toBe(text);
    }
  });

  test("does not let a YAML tag build a function", () => {
    const tagged = '---\nrun: !!js/function "function () {}"\n---\n';

    expect(() => parseFrontMatter(tagged, SOURCE)).toThrow("unknown tag");
  });

  test("fails on malformed YAML every time it is read", () => {
    const broken = "---\ndescription: [unclosed\n---\n";

    expect(() => parseFrontMatter(broken, SOURCE)).toThrow();
    expect(() => parseFrontMatter(broken, SOURCE)).toThrow();
  });
});

describe("the engines handed to the package", () => {
  // The second guard: these hold with the check of the name left out.
  for (const opening of ["---js", "---javascript", "---JavaScript", "---json"]) {
    test(`throw for ${JSON.stringify(opening)}`, () => {
      expect(() => matter(marked(opening), FRONT_MATTER_OPTIONS)).toThrow(
        "an engine that is not YAML"
      );
      expect(probe.frontMatterMarker).toBeUndefined();
    });
  }
});

describe("stringifyFrontMatter", () => {
  test("writes what the package writes for a body without front matter", () => {
    const data = { name: "made-up", description: "A made-up thing: with a colon" };

    expect(stringifyFrontMatter("\n# Body\n", data, SOURCE)).toBe(
      matter.stringify("\n# Body\n", data, {})
    );
  });

  test("refuses a body that names an executing language, without running it", () => {
    expect(() => stringifyFrontMatter(marked("---js"), {}, SOURCE)).toThrow(
      FrontMatterRefusedError
    );
    expect(probe.frontMatterMarker).toBeUndefined();
  });
});
