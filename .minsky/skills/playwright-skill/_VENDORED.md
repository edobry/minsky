# Vendored from https://github.com/lackeyjb/playwright-skill

- **Source:** https://github.com/lackeyjb/playwright-skill/blob/bb7e920d376022958214e349ef25498a2644e189/skills/playwright-skill/SKILL.md
- **Commit SHA:** bb7e920d376022958214e349ef25498a2644e189
- **File SHA:** 98c82145c25bacda82a8d8e832c733cc08826007
- **Vendored:** 2026-05-12
- **Task:** mt#1777
- **Bundle:** mt#1768 (Cockpit design + engineering bundle)

This skill is vendored from the upstream repo with one local security modification below. To
update, refetch from the source URL, replace `.minsky/skills/playwright-skill/SKILL.md` (preserving
frontmatter), re-apply the security modification below, and run `minsky compile`.

## Modification 1 (mt#4514): origin-scope auth headers instead of global `PW_EXTRA_HEADERS`

In `## Custom HTTP Headers`, removed guidance to pass authentication tokens globally via
`PW_HEADER_NAME` / `PW_EXTRA_HEADERS` (which Playwright attaches to every outbound request,
including third-party assets and cross-origin navigations). Restricted global headers to
non-secret diagnostic/identification headers and added an origin-checked `page.route()` pattern for
attaching `Authorization` headers only to `new URL(TARGET_URL).origin`.
