#!/usr/bin/env bun
// The root .bin/tsc and the compiler API belong to TypeScript 5. A workspace bin must
// exist before Bun installs its nested dependencies, so point it at this file.
import "./node_modules/typescript/lib/tsc.js";
