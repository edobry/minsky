import { expect, test } from "bun:test";
import { inspect } from "node:util";
import { exactOutput, checkProbeValue } from "./delivery-scenarios";

const KEY = "name";
const NAME = "deliver_message";
const MESSAGE = "synthetic-original-🐾";
const FRAGMENT = "fragment-only";

for (const form of ["string", "array"] as const) {
  test(`the ${form} probe rejects a changed body without disclosing either value`, () => {
    function verify(text: string) {
      const output = form === "string" ? text : [{ type: "input_text", text }];
      exactOutput([{ type: "function_call_output", name: NAME, output }], MESSAGE, KEY, NAME);
    }
    verify(MESSAGE);
    let caught: unknown;
    try {
      verify(FRAGMENT);
    } catch (error) {
      caught = error;
    }
    expect(caught instanceof Error).toBe(true);
    if (!(caught instanceof Error)) throw new Error("The mismatch must be observable");
    const detail = [caught.message, inspect(caught), JSON.stringify(caught)].join("\n");
    expect(detail.includes(MESSAGE) || detail.includes(FRAGMENT)).toBe(false);
    expect(caught.message).toBe(
      `delivery mismatch (received ${Buffer.byteLength(FRAGMENT)} bytes, expected ${Buffer.byteLength(MESSAGE)} bytes)`
    );
  });
}

test("the archive comparison checks exact content even for same-length bodies", () => {
  const expected = { state: "original", body: MESSAGE };
  checkProbeValue("archive", { ...expected }, expected);
  const changed = { ...expected, body: MESSAGE.replace("original", "replaced") };
  const bytes = Buffer.byteLength(JSON.stringify(expected));
  expect(Buffer.byteLength(JSON.stringify(changed))).toBe(bytes);
  let failure: unknown;
  try {
    checkProbeValue("archive", changed, expected);
  } catch (error) {
    failure = error;
  }
  expect(failure instanceof Error).toBe(true);
  if (!(failure instanceof Error)) throw new Error("Missing archive failure");
  expect(failure.message).toBe(
    `archive mismatch (received ${bytes} bytes, expected ${bytes} bytes)`
  );
  const detail = [inspect(failure), JSON.stringify(failure)].join("\n");
  expect(detail.includes(MESSAGE) || detail.includes(changed.body)).toBe(false);
});
