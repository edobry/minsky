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
import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import {
  formatChangesetId,
  parseChangesetId,
  parseGitHubRepoRef,
} from "@minsky/shared/changeset-id";
import {
  ROUTABLE_ENTITY_TYPES,
  entityToMinskyUri,
  entityToPath,
  parseMinskyUri,
  type RoutableEntityType,
} from "../../cockpit/web/lib/entity-codec";

/** The configured origins a link can be built on. Both optional. */
export interface EntityLinkBases {
  /** Origin where the principal's devices reach the cockpit web UI. */
  cockpitUrl?: string;
  /** Origin that serves the `/r/<type>/<id>` bridge route. */
  bridgeUrl?: string;
}

function isRoutableEntityType(type: string): type is RoutableEntityType {
  return (ROUTABLE_ENTITY_TYPES as readonly string[]).includes(type);
}

/**
 * Reduce a configured base to `scheme://host[:port][/path]` with no trailing slash, or
 * `undefined` when it cannot safely carry a link.
 *
 * A link lands in chat messages and stored transcripts, so the base may hold nothing
 * that authenticates: userinfo (`https://user:secret@host`), a query (`?token=`) and a
 * fragment are all refused rather than stripped. Stripping would emit a link that
 * differs from what the operator configured, and silently so.
 */
export function normalizeLinkBase(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  // `URL` reports an empty `search`/`hash` for a bare trailing `?` or `#`, so the
  // characters themselves are checked.
  if (trimmed.includes("?") || trimmed.includes("#")) return undefined;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (url.username || url.password) return undefined;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/**
 * Build the web link for one entity, or `undefined` when none can be built.
 *
 * The id is validated the way the bridge route validates it: it must round-trip
 * through the shared codec unchanged. That inherits every codec rule (routable types,
 * changeset id forms) without a second copy that could drift.
 *
 * Uuid-keyed entities (ask, memory, session) must be passed their UUID. ADR-029 makes
 * the UUID the sole link target; a short id such as `ask#12` is a label.
 */
export function buildEntityLink(
  type: string,
  id: string | null | undefined,
  bases: EntityLinkBases
): string | undefined {
  if (!id || !isRoutableEntityType(type)) return undefined;
  const parsed = parseMinskyUri(entityToMinskyUri(type, id));
  if (!parsed || parsed.type !== type || parsed.id !== id) return undefined;

  const cockpitBase = normalizeLinkBase(bases.cockpitUrl);
  if (cockpitBase) return `${cockpitBase}${entityToPath(type, id)}`;

  const bridgeBase = normalizeLinkBase(bases.bridgeUrl);
  if (bridgeBase) return `${bridgeBase}/r/${type}/${encodeURIComponent(id)}`;

  return undefined;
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
