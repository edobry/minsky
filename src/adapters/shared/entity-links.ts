/**
 * Web links for the entities a tool result names (mt#5462).
 *
 * On Claude Code a `MessageDisplay` hook turns a bare `mt#NNNN` or `PR #N` into a
 * `minsky://` link as the message is displayed. A chat surface that reaches Minsky
 * through an MCP connector has no such hook, accepts only http(s) link targets, and
 * its agent may only pass on a link a tool returned for the item. So the tools that
 * name an entity return one, as an optional `link` field.
 *
 * Two forms, chosen by configuration (`mcp.entityLinks`), never by a hardcoded host:
 *
 *   cockpitUrl  ->  <cockpitUrl><entityToPath(type, id)>      the cockpit page itself
 *   bridgeUrl   ->  <bridgeUrl>/r/<type>/<encoded id>         the bridge interstitial
 *
 * The cockpit form wins when both are set: it needs no `minsky://` scheme handler, so
 * it also opens on a device that has none (a phone on the same tailnet). The bridge
 * form (`src/mcp/deeplink-bridge.ts`) hands off to `minsky://` and is a dead end
 * there.
 *
 * Failure direction is fixed, the same one the display hook keeps: no usable base, or
 * an id the shared codec does not accept, yields NO link. A wrong target is never
 * emitted.
 */
import { UUID_RE } from "@minsky/shared/constants";
import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import {
  formatChangesetId,
  parseChangesetId,
  parseGitHubRepoRef,
} from "@minsky/shared/changeset-id";
import {
  ROUTABLE_ENTITY_TYPES,
  parseMinskyUri,
  type RoutableEntityType,
} from "../../cockpit/web/lib/entity-codec";
import { buildEntityLink, type EntityLinkBases } from "./entity-link-build";

export { buildEntityLink, normalizeLinkBase, type EntityLinkBases } from "./entity-link-build";

/** An entity named by a web link, with the id segment exactly as the URL carries it. */
export interface ParsedEntityLink {
  type: RoutableEntityType;
  /** Still percent-encoded, and not validated: a short or truncated id arrives as written. */
  rawId: string;
}

/** A one-character id every entity type accepts, used to read back the builder's prefix. */
const PROBE_ID = "1";

/** The part before the id in each link `buildEntityLink` can produce for one base. */
function entityLinkPrefixes(
  bases: EntityLinkBases
): Array<{ type: RoutableEntityType; prefix: string }> {
  // One base at a time: with both set the builder emits only the cockpit form, while
  // links of either form are links.
  const single: EntityLinkBases[] = [
    { cockpitUrl: bases.cockpitUrl },
    { bridgeUrl: bases.bridgeUrl },
  ];
  return single.flatMap((base) =>
    ROUTABLE_ENTITY_TYPES.flatMap((type) => {
      const link = buildEntityLink(type, PROBE_ID, base);
      return link ? [{ type, prefix: link.slice(0, -PROBE_ID.length) }] : [];
    })
  );
}

/**
 * The inverse of `buildEntityLink` (mt#5919): which entity a web address opens, or `null`.
 *
 * With a configured base, only addresses under it count, and the id is returned as
 * written so a caller can report a wrong one. With none configured the origin cannot
 * be checked, so the address is matched on the path shape alone and only when its id
 * is one the builder accepts (a full UUID for the uuid-keyed types): an unrelated
 * `/memory/overview` page is then not mistaken for an entity.
 */
export function parseEntityLink(url: string, bases: EntityLinkBases = {}): ParsedEntityLink | null {
  const configured = entityLinkPrefixes(bases);
  let prefixes = configured;
  if (configured.length === 0) {
    let origin: string;
    try {
      origin = new URL(url).origin;
    } catch {
      // intentional-swallow: not a URL, so not an entity link.
      return null;
    }
    prefixes = entityLinkPrefixes({ cockpitUrl: origin, bridgeUrl: origin });
  }
  for (const { type, prefix } of prefixes) {
    if (!url.startsWith(prefix) || url.length === prefix.length) continue;
    const rawId = url.slice(prefix.length);
    if (configured.length === 0 && !isAcceptableId(type, rawId)) continue;
    return { type, rawId };
  }
  return null;
}

const UUID_KEYED_TYPES: readonly string[] = ["ask", "memory", "session", "conversation"];

function isAcceptableId(type: RoutableEntityType, rawId: string): boolean {
  if (UUID_KEYED_TYPES.includes(type)) return UUID_RE.test(rawId);
  const parsed = parseMinskyUri(`minsky://${type}/${rawId}`);
  if (!parsed) return false;
  return type !== "task" || /^[a-z]+#\d+$/i.test(parsed.id);
}

/** Every entity web link in a piece of text, markdown or bare. */
export function findEntityWebLinks(
  text: string,
  bases: EntityLinkBases = {}
): Array<ParsedEntityLink & { url: string; index: number }> {
  const found: Array<ParsedEntityLink & { url: string; index: number }> = [];
  for (const match of text.matchAll(/https?:\/\/[^\s<>()[\]"'`]+/gi)) {
    const url = match[0].replace(/[.,;:!?*]+$/, "");
    const parsed = parseEntityLink(url, bases);
    if (parsed) found.push({ ...parsed, url, index: match.index ?? 0 });
  }
  return found;
}

/**
 * Which repository a changeset row belongs to, as far as its link is concerned.
 *
 * `ambient`: the caller named no repository, so the row came from the default project.
 * `explicit`: the caller named one. `repoUrl` is what it resolved to, or `null` when it
 * did not resolve.
 */
export type ChangesetLinkScope = { kind: "ambient" } | { kind: "explicit"; repoUrl: string | null };

/**
 * The id a changeset link must carry, or `undefined` when no link can name the row's
 * repository.
 *
 * A PR number is unique only per repository, and the cockpit resolves a BARE number
 * against the default project (see `parseMinskyUri` in the entity codec). So a bare
 * number is a correct target only for a row that came from the default project. For a
 * row read from an explicitly named repository, the link uses the qualified
 * `owner/repo#N` form, which names its own repository. When that form cannot be
 * derived (the repository is not a GitHub one this can parse), there is no link: a
 * bare number there would open a different PR with the same number.
 *
 * An id that is already qualified is kept as it is.
 */
export function changesetLinkId(id: string, scope: ChangesetLinkScope): string | undefined {
  const parsed = parseChangesetId(id);
  if (!parsed) return undefined;
  if (parsed.repo || scope.kind === "ambient") return parsed.canonical;
  const repo = parseGitHubRepoRef(scope.repoUrl);
  return repo ? formatChangesetId(repo, parsed.prNumber) : undefined;
}

/**
 * Return `row` with a `link` field when one can be built, and `row` itself (the same
 * object, no `link` key) when not. With nothing configured a result is therefore
 * exactly what it was before this field existed.
 */
export function withEntityLink<T extends object>(
  row: T,
  type: string,
  id: string | null | undefined,
  bases: EntityLinkBases
): T & { link?: string } {
  const link = buildEntityLink(type, id, bases);
  return link ? { ...row, link } : row;
}

/**
 * Read the configured bases. Never throws: a link is an optional convenience, so a
 * configuration that is not initialized yields no bases instead of failing the read
 * that wanted to carry one.
 */
export async function loadEntityLinkBases(): Promise<EntityLinkBases> {
  try {
    const { getConfiguration } = await import("@minsky/domain/configuration/index");
    const links = getConfiguration().mcp?.entityLinks;
    return { cockpitUrl: links?.cockpitUrl, bridgeUrl: links?.bridgeUrl };
  } catch (error) {
    log.debug("entity links: configuration unavailable, results carry no link", {
      error: getLoggableErrorSummary(error),
    });
    return {};
  }
}
