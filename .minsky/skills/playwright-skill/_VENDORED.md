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

## Modification 1 (mt#4514): restrict `## Custom HTTP Headers` to non-secret headers

In `## Custom HTTP Headers`, removed guidance to pass authentication tokens globally via
`PW_HEADER_NAME` / `PW_EXTRA_HEADERS`. Restricted global headers to non-secret
diagnostic/identification headers and added an explicit warning not to pass secrets or auth tokens
via global headers, `extraHTTPHeaders`, or `route.continue({ headers })` (which still propagates
headers across cross-origin redirects), directing users to login flows or domain-scoped Playwright
`storageState` instead.
