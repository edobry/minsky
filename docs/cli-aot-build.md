# Opt-in AOT build of the Minsky CLI

Bun 1.5 adds an experimental ahead-of-time compiler (`bun build --compile --aot`) that turns
JavaScript and TypeScript into machine code. `scripts/build-aot.ts` builds the Minsky CLI that way.
AOT remains opt-in. The default build, CI and deployments use the JS bundle (`dist/minsky.js`).
CI and release workflows use Bun 1.5.0. Service images and the site remain on Bun 1.4.2
during the first stage of the upgrade.

## Build

The script needs Bun 1.5.0 or newer and refuses to run on an older one. It never falls back to a
plain `--compile` executable. Run it with a 1.5 binary directly:

```sh
/path/to/bun-1.5/bun scripts/build-aot.ts --verify
```

`bun run build:aot` also works, but only when a 1.5 `bun` is first on `PATH`: the package script
invokes `bun` by name, so it picks up whatever `PATH` resolves.

Options:

- `--outfile=<path>`: where to write the executable and its sibling `.assets` directory. The default
  is `dist-native/minsky-aot`.
- `--verify`: copy the executable and companion directory to a temporary location outside the checkout.
  Verify startup, MCP health and the shim, project initialization, and the built Cockpit from an
  unrelated working directory. See [Native CLI distribution](cli-native-distribution.md) for the
  verification options.

The output is a macOS arm64 executable of about 150 MB when built on macOS arm64.

The portable npm package contains the JS CLI bundle and its runtime assets. Native builds default to
`dist-native/`, outside that package, and the portable file list also excludes the legacy
`dist/minsky-aot` executable. Keep custom native output paths outside the package's `dist/` directory,
for example by passing `--outfile=/tmp/minsky-aot`.

## Why it compiles from source

The input is `src/native-cli.ts`, which loads `src/cli.ts` from the TypeScript module graph. Compiling the single-file bundle fails with
TS100057: the bundle's module initializers become one function, and gpt-tokenizer's encoding table
then needs a stack frame of about 1.6 MB, over the compiler's limit. Minifying or not makes no
difference. Compiling the module graph from source keeps each module separate and avoids it.

Compiling source means the AOT compiler type-checks it, and nothing in the build suppresses that.

## External packages

The JS bundle leaves `tiktoken`, `@pnpm/tabtab`, `typescript` and `vite` external and loads them
from `node_modules` at run time. An AOT executable resolves imports inside its own embedded
filesystem, so a statically imported external package makes the CLI fail at startup. The AOT build
therefore embeds `tiktoken`, `@pnpm/tabtab` and `typescript`.

Only `vite` stays external. It is imported dynamically, and only by `cockpit start --dev`, which
does not work from the AOT executable.

## Runtime files

The native build packages the migrations, rule corpus, baseline hook files and built Cockpit in an
adjacent `.assets` directory. Move both the executable and its companion together. See
[Native CLI distribution](cli-native-distribution.md) for installation, verification and runtime
prerequisites.

With `--aot`, Bun also stops autoloading `.env` and `bunfig.toml` from the working directory, so set
configuration through the environment or the Minsky config file.

## Measured startup

On macOS arm64 with Bun 1.5.0, from an isolated `HOME`, median of 7 runs:

| Command     | AOT executable | Plain `--compile` | JS bundle (`bun dist/minsky.js`) |
| ----------- | -------------: | ----------------: | -------------------------------: |
| `--version` |          55 ms |            276 ms |                           287 ms |
| `--help`    |         115 ms |            426 ms |                           412 ms |

The first launch of a newly built executable took about 210 ms for `--version`. These are
single-machine measurements on a shared host, not a projection for long-running services.
