/**
 * MCP (Model Context Protocol) Configuration Schema
 *
 * Defines the project-level MCP transport preferences written to config.yaml
 * during `minsky init`. These represent project-level invariants, not
 * client-specific registration details.
 */

import { z } from "zod";

/**
 * MCP configuration schema
 */
export const mcpConfigSchema = z
  .object({
    transport: z.enum(["stdio", "sse", "httpStream"]).default("stdio"),
    port: z.number().optional(),
    host: z.string().optional(),

    /**
     * Operator->service auth for the hosted Minsky MCP endpoint.
     */
    auth: z
      .object({
        /**
         * Bearer token the operator presents to the hosted Minsky MCP endpoint.
         * Sourced from `MINSKY_MCP_AUTH_TOKEN` (env source, highest priority) or
         * set directly in config. Consumed by `reviewer.retrigger` (mt#2346) to
         * authenticate against the reviewer service's `/retrigger` endpoint — the
         * reviewer service holds the same token, so on-demand triggering never
         * needs the webhook HMAC secret. Promoted from `HOOK_ONLY_ENV_VARS` to a
         * real config path per its standing TODO.
         */
        token: z.string().min(1).optional(),
      })
      .optional(),

    /**
     * Where the `link` field in tool results points (see
     * `src/adapters/shared/entity-links.ts`). A chat surface that reaches Minsky
     * through an MCP connector accepts only http(s) link targets and has no
     * display hook to linkify ids, so the tools that name a task, ask, memory,
     * workspace or changeset return a web link built on one of these origins.
     * With neither set, results carry no `link`.
     *
     * Machine scope: the value is an address of THIS machine's services, so it
     * belongs in user config or `.minsky/config.local.yaml`, not in the committed
     * project file.
     *
     * These live under `mcp` and not under `cockpit` on purpose. `cockpit` is a
     * `strictObject`, so a key added there makes every older checkout (another
     * session's workspace, say) fail configuration load the moment the key is set
     * in user config. This section is a plain object: an older checkout drops a
     * key it does not know.
     *
     * The values are validated where a link is built, not here. A base that is
     * empty, is not an absolute http(s) URL, or carries userinfo, a query or a
     * fragment yields no link; it does not fail configuration load for a cosmetic
     * field. That is why both are bare `z.string()` with no `.min(1)`: an empty
     * value must load.
     */
    entityLinks: z
      .object({
        /**
         * Origin where the principal's devices reach the cockpit web UI, e.g. a
         * Tailscale Serve address (`http://my-node.tail1234.ts.net:3737`). A link
         * is this origin plus the cockpit's own path for the entity. Preferred
         * over `bridgeUrl` when both are set, because the page opens on a device
         * with no `minsky://` handler.
         */
        cockpitUrl: z.string().optional(),
        /**
         * Origin that serves the `/r/<type>/<id>` bridge route
         * (`src/mcp/deeplink-bridge.ts`), e.g. a hosted MCP server. A link is this
         * origin plus that route, which hands off to `minsky://<type>/<id>`.
         */
        bridgeUrl: z.string().optional(),
      })
      .optional(),
  })
  .optional();

export type McpConfig = z.infer<typeof mcpConfigSchema>;
