# @minsky/site

Marketing site for Minsky — the cyberbrain substrate. The site is offline at the moment; `deploy.config.ts` in this folder holds the state. There is no custom marketing domain yet; do not assume `minsky.dev`, which is owned by a third party.

## Stack

- **Astro 5** — component composition, static output, first-class SEO
- **Tailwind v4** — design tokens via `@theme inline`; brand palette in `src/styles/global.css`
- **React 19** (islands only) — used sparingly for motion components
- **Motion** (formerly Framer Motion) — ambient identity motion per `docs/brand-system.md` §3

## Brand

All brand tokens, voice rules, and anti-patterns live in:

- [`docs/brand-system.md`](../../docs/brand-system.md) — operational reference (tokens, palette, vocabulary)
- [`.claude/skills/minsky-brand/SKILL.md`](../../.claude/skills/minsky-brand/SKILL.md) — agent-consumable brand foundation
- [`.claude/skills/marketing-site-design/SKILL.md`](../../.claude/skills/marketing-site-design/SKILL.md) — marketing-surface layer
- [`.claude/skills/pz-voice/SKILL.md`](../../.claude/skills/pz-voice/SKILL.md) — principal's literary voice register

Surface-level rules in short form:

- **Idiom B** (product-screenshot dominant, restrained). Never Idiom A.
- **Cyberbrain / Section 9** cultural code. References atmospheric, never literal.
- **Magilumière tonal lock** — serious B2B operational professionalism.
- **Sentence case. Present tense. No exclamation.** No SaaS hyperbole.

## Local dev

```bash
cd services/site
bun install
bun run dev
```

Default port 4321 (override with `PORT`).

## Build & preview

```bash
bun run build
bun run preview
```

Static output lands in `services/site/dist/`.

## Talk decks

Slidev talk decks (repo-root `talks/<name>/`) are published here under
`public/talks/<name>/` and served at `/talks/<name>/` on the site.

**Why a committed snapshot.** The Railway deploy uses `rootDirectory: services/site`,
so the build cannot reach repo-root `talks/` to build the deck during `astro build`.
The built deck is therefore committed under `public/talks/<name>/` (Astro copies
`public/` verbatim into `dist/`). Regenerate after editing slides:

```bash
cd services/site
bun run build:talks   # rebuilds talks/when-the-agent-is-wrong into public/talks/...
```

Then commit the regenerated `public/talks/...` output.

**Prerequisites for `build:talks`.** The script `cd`s into the deck subproject and runs
`bun install --frozen-lockfile` before `slidev build`, so it requires **bun** (not
npm/yarn/pnpm) and a committed, up-to-date `talks/when-the-agent-is-wrong/bun.lock`. This
matches the repo-wide bun mandate; it is intentionally not tool-agnostic. If the lockfile
drifts, `--frozen-lockfile` fails fast — run `bun install` in the deck dir, commit the
updated `bun.lock`, then re-run `build:talks`.

**Security note — vendored slidev bundle.** The committed snapshot includes slidev's
vendored presenter-notes renderer (`assets/slidev/NoteDisplay.*.js`), which assigns
author-authored notes via `innerHTML`. This is upstream slidev's generated code, not ours;
the notes are authored by us (not untrusted third-party input) and the deck is served as a
read-only static snapshot, so the `innerHTML` path is not an exploitable XSS sink in this
context. No Content-Security-Policy is applied to the site today (adding a site-wide CSP was
deliberately deferred as a separate, larger change). If decks ever render externally-supplied
content, revisit with a `/talks/*` CSP as defense-in-depth.

**SPA deep links.** Slidev decks are client-routed SPAs; `/talks/<deck>/5` has no
file on disk. `src/server.ts` has an SPA fallback that serves the deck's
`index.html` (200) for any unmatched `/talks/<deck>/*` path, so deep links to a
specific slide work.

**Also on GitHub Pages.** `.github/workflows/deploy-talks.yml` builds the same
decks and deploys them to GitHub Pages (`https://edobry.github.io/minsky/<deck>/`)
automatically on push to `main`. That GH Pages URL is the canonical advertised
link (e.g., on the deck's own closing slide); this site copy is a same-domain
mirror. The two can drift if you regenerate one but not the other — GH Pages
rebuilds automatically; the site snapshot is the manual `build:talks` step above.

## Deploy

Not deployed at present: `deploy.config.ts` declares `not-deployed`, and its comment says how to
bring the site back. The Railway configuration is kept:

- `infra/index.ts` — canonical IaC: Railway service definition + env vars (Pulumi + TF bridge)
- `services/site/deploy.config.ts` — platform declaration; keeps the Railway project/service/environment IDs, unread while offline
- `services/site/nixpacks.toml` — build/install/start commands

The `minsky-site` Railway project and service exist. The service needs this Railway-side configuration:

1. **Source repository:** `edobry/minsky`.
2. **Root directory:** `services/site`.

The project also carries three unused `Postgres*` services. The Astro static site needs no database; removing them requires the principal's authorization.

To manage Railway env vars via Pulumi:

```bash
cd infra
PULUMI_CONFIG_PASSPHRASE="" pulumi preview --refresh   # dry-run
PULUMI_CONFIG_PASSPHRASE="" pulumi up --refresh        # apply
```

## Phase progress

- [x] Phase 1: Foundation — Astro scaffold, brand tokens, base Layout, SEO scaffold
- [ ] Phase 2: Hero — locked headline, left-caption + right-product-screenshot, two CTAs, co-product logo strip
- [ ] Phase 3: Substrate-walkthrough — 8 Minsky product scenes (4+ as real screenshots)
- [ ] Phase 4: Polish — sitemap, robots.txt, footer CTA, full SEO floor
- [ ] Phase 5: Railway service config + deploy
- [ ] Phase 6: Cleanup — remove `~/Projects/minsky-site` legacy scaffold

## Cross-references

- `services/minsky-mcp/`, `services/reviewer/` — sibling Railway service patterns
