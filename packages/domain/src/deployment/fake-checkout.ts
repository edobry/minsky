/** Test double for {@link CheckoutReader}: a checkout held in memory, as path -> text. */

import type { CheckoutReader } from "./loaded-files";

export class FakeCheckout implements CheckoutReader {
  constructor(private readonly files: Readonly<Record<string, string>>) {}

  read(path: string): string | null {
    return this.files[path] ?? null;
  }

  list(dir: string): readonly string[] {
    const prefix = dir === "" ? "" : `${dir}/`;
    const names = Object.keys(this.files)
      .filter((path) => path.startsWith(prefix))
      .map((path) => path.slice(prefix.length).split("/")[0] ?? "");
    return [...new Set(names)];
  }
}
