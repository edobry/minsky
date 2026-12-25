/**
 * Building one web link for an entity. Import these through `./entity-links`.
 *
 * Apart from it only so that the display hook (mt#5964) can build links without
 * loading the logger and configuration that module imports: the hook runs once
 * per batch of displayed lines. Keep this file's imports to the pure codec.
 */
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
