/**
 * @fileoverview Small helpers shared by several custom ESLint rules.
 *
 * Extracted by mt#5403 from byte-identical copies that had accumulated in
 * `no-raw-colors-in-cockpit`, `no-entity-id-param-drift`,
 * `require-guard-outcome-in-fire-log` and `require-hook-domain-bootstrap`.
 */

import { sep as pathSep } from "node:path";

/** Convert a native filesystem path to a forward-slash path. */
export function toPosix(filename) {
  return filename.split(pathSep).join("/");
}

/**
 * String value of an import source / dynamic-import argument, or null.
 * A template literal with no substitutions is still a static specifier.
 */
export function sourceValue(node) {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis.map((q) => q.value.cooked ?? "").join("");
  }
  return null;
}
