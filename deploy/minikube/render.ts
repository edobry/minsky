#!/usr/bin/env bun
import { synthesize } from "./chart";

const list = synthesize(Bun.argv.slice(2));
await Bun.write(Bun.stdout, `${JSON.stringify(list, null, 2)}\n`);
