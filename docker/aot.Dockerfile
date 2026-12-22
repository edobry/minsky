# Opt-in service builds only. Keep the Bun pin aligned with the default JS images.
# See docs/native-service-images.md for target names, runtime contracts and rollback.
FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS runtime
WORKDIR /app
ENV PORT=3000
EXPOSE 3000

# The Dockerfile-specific ignore file admits the complete workspace manifest set
# and the source needed by these builders. AOT typechecking needs dev dependencies.
FROM runtime AS builder
COPY . .
RUN bun install --frozen-lockfile --ignore-scripts

FROM builder AS mcp-build
ARG BUILD_COMMIT=""
# A source archive has no Git metadata. Use the same command and companion builder
# as build:aot, accepting an explicit revision instead of probing the checkout.
RUN --network=none bun - <<'BUN'
import { AOT_ENTRY, buildAotCommand } from "./scripts/build-aot.ts";
import { buildNativeAssets } from "./scripts/lib/native-distribution-build.ts";
import { assetDirectoryForExecutable } from "@minsky/shared/native-distribution";
const outfile = "/out/minsky-aot";
const bunPath = process.execPath;
const buildCommit = process.env.BUILD_COMMIT;
buildNativeAssets(process.cwd(), assetDirectoryForExecutable(outfile), bunPath, 600_000);
const command = buildAotCommand({ bunPath, outfile, entry: AOT_ENTRY, buildCommit });
const result = Bun.spawnSync(command, { stdout: "inherit", stderr: "inherit" });
if (result.exitCode !== 0) throw new Error("MCP native compilation failed");
BUN

FROM runtime AS mcp-native
COPY --from=mcp-build /out/ ./
COPY --from=mcp-build /app/.minsky/config.yaml ./.minsky/config.yaml
CMD ["sh", "-c", "exec /app/minsky-aot mcp start --http --host 0.0.0.0 --port \"$PORT\" --require-auth"]

FROM builder AS reviewer-build
# Keep source locations in the binary. The migrator resolves its journal and SQL
# relative to import.meta.dir inside the compiled filesystem.
# Compile the real provider's launcher configuration with the same flags as
# the server. The probe runs in the final filesystem without any login or keys.
COPY <<'TS' ./probe.ts
import { buildMcpConfig } from "./services/reviewer/src/claude-cli-provider";
const relay = "/tmp/fixture/relay.json";
await Bun.write(relay, "{}");
const config = JSON.parse(JSON.stringify(buildMcpConfig(relay)));
const { command, args } = config.mcpServers.reviewer;
if (command !== "/app/reviewer-bun") throw new Error("File helper would start the wrong executable");
const result = Bun.spawn([command, ...args], {
  stdin: Buffer.from('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n'),
  timeout: 5000,
});
const output = await new Response(result.stdout).text();
if ((await result.exited) !== 0) throw new Error("Compiled Reviewer could not launch the file helper");
const reply = JSON.parse(output);
const tools = reply.result.tools.map((tool: { name: string }) => tool.name).sort();
if (reply.id !== 1 || tools.join(",") !== "list_directory,read_file") {
  throw new Error("Unexpected file helper response");
}
console.log("Compiled Reviewer file helper returned both tools");
TS
RUN --network=none <<'SH'
set -eu
for entry in services/reviewer/src/server.ts probe.ts; do
  bun build --compile --aot --env=disable \
    --asset=services/reviewer/migrations --define 'process.execPath:"/app/reviewer-bun"' \
    --outfile="/app/$(basename "$entry" .ts)" "$entry"
done
SH

FROM runtime AS reviewer-native
COPY --from=reviewer-build /app/server ./reviewer
# The Claude provider starts its stdio helper with process.execPath and an
# import.meta.dir-relative script. AOT makes the former the server executable
# and the latter a virtual path, neither usable by the separate CLI process.
COPY --from=reviewer-build /app/services/reviewer/src/claude-file-tools-mcp.ts /app/services/reviewer/src/file-tool-definitions.ts ./
COPY --chmod=755 <<'SH' /app/reviewer-bun
#!/bin/sh
case "$1" in
  */claude-file-tools-mcp.ts) shift; exec bun /app/claude-file-tools-mcp.ts "$@" ;;
  *) exec bun "$@" ;;
esac
SH
RUN --network=none --mount=from=reviewer-build,source=/app/probe,target=/tmp/probe \
    --mount=type=tmpfs,target=/tmp/fixture /tmp/probe
CMD ["/app/reviewer"]
