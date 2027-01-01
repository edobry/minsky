# Cursor rules output

This directory holds generated Cursor-format rule files (`.mdc`). The source of those rules is
`.minsky/rules/`. Do not edit the generated files here; the next `minsky compile` overwrites them.

Hand-authored files in this directory, including this README, stay yours and are not compile output.

## Workspaces

Minsky task workspaces are isolated clones at `~/.local/state/minsky/sessions/<uuid>/`.
Each workspace compiles its own generated outputs from the `.minsky/` sources on that clone.
There is no manual copy of rule files between workspaces.

## Commands

```bash
minsky rules list
minsky rules get <rule-id>
minsky compile
```

`minsky rules get` reads the rule from the current workspace sources. After you change a source,
run `minsky compile`.
