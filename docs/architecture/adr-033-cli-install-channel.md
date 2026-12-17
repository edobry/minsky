# ADR-033: Install channel for the Minsky CLI

**Status:** Accepted (ask#6804 answered "(a) npm/bun global package" by the principal, 2026-08-03T21:52Z)
**Date:** 2026-08-03

> **Package name: `@edobry/minsky`, not `minsky`.**
>
> npm **refuses to create** the unscoped name. Verified with a real authenticated `PUT`:
>
> ```
> 403 Forbidden - PUT https://registry.npmjs.org/minsky
> Package name too similar to existing package minify;
> try renaming your package to '@edobry/minsky' and publishing with 'npm publish --access=public'
> ```
>
> **The CLI command is NOT scoped.** `bin` maps command names independently of package name, so a
> scoped package still installs a plain `minsky`. The user-visible difference is one line of install
> documentation; nothing about using the tool differs.
>
> A 404 from `npm view minsky` does **not** mean a name is claimable. The similarity guard runs at
> `PUT` time and has no pre-flight endpoint. The only names knowably available in advance are scoped
> ones under a scope you already own.
>
> **The guard is measurably inconsistent, so an appeal stays open.** `minsky`→`minify` is
> Levenshtein distance 2; `mintlify`→`minify` is _also_ distance 2, and `mintlify` exists
> (`GET /mintlify` → 200, `GET /minify` → 200, `GET /minsky` → 404). If npm support grants an
> exception, the unscoped name would be ADDED alongside the scoped one.

## Decision

**Distribute the Minsky CLI as a published npm-registry package, `@edobry/minsky`, installed via `bun add -g @edobry/minsky`, with the existing `dist/` bundle + adjacent-assets layout as the shipped artifact.** The tag-triggered compiled-binary release workflow (`release.yml`, 5-platform `bun build --compile` matrix) stays as a secondary artifact and is NOT the supported install channel until its asset story is built. Homebrew is deferred; if added later it wraps the decided channel rather than introducing a new layout.

Consequences, one line each:

- A user installs with `bun add -g @edobry/minsky` (Bun is a stated prerequisite); `minsky init` then provisions working hooks — verified by the cold-start smoke this ADR ships with.
- The scoped package name `@edobry/minsky` is the channel's name; the unscoped `minsky` is not obtainable (see the package-name note above).
- Publishing requires an npm account and a registered trusted publisher (OIDC; no long-lived token), plus a versioning source: `publish-npm.yml` publishes on a `v<version>` tag that must equal `package.json`'s version, and the version bump is manual today (conventional-commit bump automation would supply it).
- The compiled binaries `release.yml` already publishes carry NO runtime assets (no migrations, no hook sources) and would fail loudly on first `init` or `persistence migrate`; they are demoted to "experimental artifact" until an embedding design exists.
- The cockpit web SPA is shipped in the package as `dist/cockpit-web` (see the asset inventory below).

Accepting this ADR = agreeing the npm/bun global package is the supported way Minsky reaches a user's machine, and that binary + Homebrew channels are explicitly deferred, not implicitly promised.

## Context

This ADR covers how Minsky is installed on a machine that is not the dev checkout, which no earlier decision addressed. The working install is a symlink from `~/.bun/install/global/node_modules/minsky` to the source checkout; everything downstream quietly assumed it.

The condition is load-bearing because the runtime must reach non-JS assets at execution time, and each asset class needs a resolution path that survives packaging. The repo already contains the template — the beyond-Minsky RFC Phase 0 triad, applied to migrations: the bundler EMITS the assets next to the bundle (`build:copy-migrations`), an ordered-candidate resolver finds them (`resolvePgMigrationsFolder()`), and a cold-start CI test proves it from outside the checkout (`cold-start-migrate.yml`).

### Asset inventory

Every non-JS file the runtime must reach at execution time, swept across `import.meta.url` / `__dirname`-relative reads in `src/` and `packages/`:

| Asset                                                                              | Resolver                                                                                        | Bundled-layout emission                                | Status                                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Postgres migrations (`storage/migrations/pg/**`: SQL, journal, bootstrap snapshot) | `resolvePgMigrationsFolder()` — 2 candidates + env override                                     | `build:copy-migrations` → `dist/storage/migrations/pg` | Solved                                                                                                                                                                                                                     |
| Observability-baseline hook sources (3 files from `.claude/hooks/`)                | `resolveHookSourceDir()` — 2 candidates + env override                                          | `build:copy-hooks` → `dist/hooks`                      | Solved                                                                                                                                                                                                                     |
| Cockpit web SPA (`src/cockpit/web/dist`)                                           | `cockpitWebDistDir()` — bundled candidate checked before the `findRepoRoot()` dev-checkout walk | `build:copy-cockpit-web` → `dist/cockpit-web`          | Solved — built SPA measures 1.6M, well under the size threshold that would have required a size-tradeoff ask; cold-start smoke: `scripts/smoke-cold-start-cockpit-web.ts` / `.github/workflows/cold-start-cockpit-web.yml` |
| Completion manifest (`src/generated/completion-manifest.json`)                     | static `import ... with { type: "json" }` — bundled into `dist/minsky.js`                       | n/a                                                    | No runtime resolution needed                                                                                                                                                                                               |
| Init rule/config templates                                                         | generated from TypeScript code, bundled                                                         | n/a                                                    | No runtime resolution needed                                                                                                                                                                                               |

Skills/agents under `.claude/` are repo-development artifacts, not runtime assets of the installed CLI; their distribution is a separate question, out of scope here.

### Prior art already in the repo

- **`scripts/cli-entry.ts`** already models four install profiles and explicitly implements **Profile D — published npm install (no `src/` present)**: the `bin` entry imports `dist/minsky.js` when no source tree exists. `package.json` already carries the publish-shaped `bin` and `files` fields (`dist/`, `scripts/cli-entry.ts`, no source). The npm channel is thus the one this codebase has been implicitly building toward; this ADR makes it the recorded decision instead of an unexercised code path.
- **`release.yml` + `justfile`** already cross-compile 5 platform binaries per `v*` tag and attach them to GitHub releases. Those binaries embed nothing: `bun build --compile` only ships what is imported, and neither `build:copy-migrations` nor `build:copy-hooks` runs on that path — so a released binary fails migrations resolution and hook provisioning by construction.

## Rationale

1. **Bun is a target-machine prerequisite regardless of channel.** The provisioned hooks carry `#!/usr/bin/env bun` shebangs and are executed by the harness as standalone Bun scripts; sessions and the test-runner also assume Bun. The single-file binary's headline advantage — no runtime dependency — therefore does not hold for Minsky's product surface today. Requiring `bun add -g` adds no prerequisite that the product doesn't already impose.
2. **The npm layout preserves the already-shipped resolver contract.** A global npm/bun install materializes the package directory verbatim: `node_modules/@edobry/minsky/dist/minsky.js` with `dist/hooks` and `dist/storage/migrations` beside it — exactly the bundled-layout candidate both resolvers try first. No new resolution mechanism is needed; the cold-start smoke proves the whole chain.
3. **The binary channel needs real design work before it is honest to offer.** Authoritative-source check: Bun's single-file-executable docs (bun.com/docs/bundler/executables) document embedding assets via `with { type: "file" }` imports, `Bun.embeddedFiles`, and an `--asset` flag for directory trees under a `/$bunfs/` virtual path. Hook sources must ultimately exist as REAL files the harness can execute by path, so a binary channel needs an extract-on-first-run step on top of embedding — a design, not a flag. Deviation from "just ship the binary" is deliberate and recorded here.
4. **Name availability is a write-time fact, not a read-time one.** `npm view minsky` returns 404 (unclaimed), but npm refuses `minsky` at PUT as too similar to the existing `minify`, so the name was never claimable and the 404 is permanent. A read endpoint returning "not found" is evidence about the registry's contents, never about whether a write will be accepted — the two are different operations with different rules, and only the write can answer. The channel ships as the scoped `@edobry/minsky`.

## Alternatives considered

- **Compiled single binary as primary (adopt release.yml as the channel).** Rejected for now: asset embedding + extraction design required (see Rationale 3), and it duplicates the Bun prerequisite anyway. The matrix build stays as an experimental artifact; promoting it later is an amendment to this ADR, not a contradiction.
- **Homebrew formula as primary.** Deferred: a formula wraps whichever artifact exists; choosing it first would still require deciding the artifact. Add-on channel candidate after the npm channel is live.
- **"Install = git clone" (status quo, documented).** Rejected: it conflates the dev environment with the product install, forecloses non-developer users, and leaves every provisioning decision resting on an accident.

## External preconditions (gate n enumeration)

Provisioning state:

1. **npm account** — PROVISIONED: the principal ran `npm login` (`npm whoami` → `edobry`). No long-lived publish token is used — see (4).
2. **Package name** — the published package is the SCOPED **`@edobry/minsky`**. Version `0.1.0` was published manually; the publish workflow shipped separately. The unscoped name was never claimed: npm rejects `minsky` at PUT as too similar to `minify`, so `npm view minsky` returning 404 is the expected steady state, **not** a signal that the name is available. See Rationale 4.
3. **Version source** — `package.json` carries `"version"` (`src/cli.ts` reads it). Automating the bump + `v*` tag is not handled yet; the bump is manual.
4. **Publish automation** — `.github/workflows/publish-npm.yml` publishes on `v*` tags via npm **trusted publishing** (OIDC, docs.npmjs.com/trusted-publishers): short-lived workflow-specific credentials, automatic provenance, no `NPM_TOKEN` secret. **SATISFIED** — the trusted publisher (repo `edobry/minsky`, workflow `publish-npm.yml`) is registered in the package's npmjs.com settings, and the pipeline has published successfully twice: run `31404298781` on tag `v0.1.1` and run `31525535545` on tag `v0.1.2`, both `conclusion: success`. If the registration is ever removed the workflow fails at the publish step with an auth error; that means "precondition gone", not a code defect.

## Release state (kept current — this is the in-repo record)

**No open release work.** Last release: **0.2.0**, published 2026-09-08 (tag `v0.2.0` on
`25773a53d`, `Publish to npm` run `34185329932`, `conclusion: success`).

The channel decided above only works if someone cuts releases through it. This section exists so the
state of the published artifact is answerable from the repository rather than from npm plus
somebody's memory.

|                      |                                                                                                                      |
| -------------------- | -------------------------------------------------------------------------------------------------------------------- |
| **Published**        | `@edobry/minsky` — see `npm view @edobry/minsky version`                                                             |
| **Release trigger**  | push a `v<version>` tag; `publish-npm.yml` verifies the tag equals `package.json`'s version, then publishes via OIDC |
| **Staleness signal** | `.github/workflows/npm-staleness.yml`, daily; logic and threshold in `scripts/check-npm-staleness.ts`                |
| **Version bump**     | manual today; automating it is not handled yet                                                                       |

### The dev-suffix convention, which is what keeps this section from going stale again

main's `package.json` carries a **prerelease suffix** at all times (`0.2.1-dev.0` today). While it
does, main can never equal a published version, so `npm view` and `package.json` cannot both read
the same version and leave a user on a stale install for whom "upgrade to the latest" is already
satisfied.

A release removes the suffix only momentarily. `publish-npm.yml` verifies the tagged commit's
version equals the tag exactly, so the release commit carries the bare version and main returns to a
suffix immediately after. That is two PRs per release today; automating the bump would collapse it
to one.

**Falsifier for a future reader:** if `npm view @edobry/minsky version` and main's `package.json`
ever read the SAME string, the convention has lapsed and a user can be left on a stale install.

### Release log

| Version | Published  | Tag → commit           | Workflow run  | Notes                                                                                                                                                                                                                                                       |
| ------- | ---------- | ---------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0.1.0   | 2026-08-10 | manual publish         | —             | published manually; the publish workflow shipped separately                                                                                                                                                                                                 |
| 0.1.1   | 2026-08-10 | `v0.1.1`               | `31404298781` | first OIDC publish                                                                                                                                                                                                                                          |
| 0.1.2   | 2026-08-11 | `v0.1.2`               | `31525535545` |                                                                                                                                                                                                                                                             |
| 0.2.0   | 2026-09-08 | `v0.2.0` → `25773a53d` | `34185329932` | Verified against the PUBLISHED artifact: a clean-sandbox `bun add @edobry/minsky@0.2.0` runs `setup db --connection-string` past the argument check to a real `ECONNREFUSED`, where `0.1.2` still errored `Non-interactive mode: pass --connection-string`. |

_This section is the in-repo record and goes stale the moment a release lands without updating it.
Update it in the same change that cuts a release._

## Relationship to the hosted/self-host fork

This ADR decides the **local CLI install channel only**. The hosted deployment path — the Railway image (cli-entry "Profile B", which builds the bundle at image-build time and never uses an install channel) and the harness-host program (mem#524) — is a separate distribution question, deliberately untouched here.

## Cross-references

Hook provisioning + resolver · migrations triad precedent · `scripts/cli-entry.ts` bin-entry install profiles · release version automation (coordinate) · tray app distribution (orthogonal artifact) · skill distribution (adjacent asset class) · mem#340 (progressive adoption T0 presumes an install channel).
