#!/usr/bin/env bun
import { beginGrokMailDelivery, finishGrokMailDelivery } from "./deliver";

const raw = await Bun.stdin.text();
const pending = beginGrokMailDelivery(raw);
process.stdout.write(`${JSON.stringify(pending.output)}\n`);
finishGrokMailDelivery(pending);
