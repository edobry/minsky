# block-secret-file-read

Denies a command that would print a secret into the transcript.

- **Event / matcher:** `PreToolUse` on shell commands (`Bash`, `mcp__minsky__session_exec`) and on
  the native `Read` tool (protected folder, key files and the explicit list of names, examples and
  public keys excepted).
- **Posture:** denies. Fails open on any error.
- **Override:** `MINSKY_ALLOW_SECRET_FILE_READ=1`, which covers all four checks.
- **Source:** `.minsky/hooks/block-secret-file-read.ts`. Its header records the incidents.

Do not answer a denial with a redaction filter
(`.minsky/rules/terminal-command-best-practices.mdc`).

## Check 1: reading a secret-bearing file

An emitting reader plus a known-secret-bearing path (`config.yaml`, `.env*`, `*.pem`,
`.mcp.json`, and so on) denies. Naming the path alone is fine.

A file is listed when **reading it emits a credential**. An earlier criterion, "holding secrets is
the file's whole purpose", excluded `.npmrc` and `.netrc`, which were already on the list, and is
why `.mcp.json` was not considered until it was added.

Narrowings:

- A grep PATTERN is not read as a path.
- The generic `credential|secret` name match does not fire on a source file (`.ts`/`.js`).
- That rescue keys on the file's extension, and a directory argument has none. So a token also
  escapes when it is a REPO-RELATIVE path rooted at `src`/`packages`/`scripts`/`services`
  (anchored at the start, `./` tolerated) AND carries no data extension. The second half is
  load-bearing: a root-prefix test alone would newly permit
  `packages/domain/src/secrets/prod.yaml`. Anchoring is deliberate: matching such a segment
  anywhere would carve out `/var/secrets/services/credentials`.
- Residuals, both denying: `docs/credentials/`, and an ABSOLUTE path into repo source.

### The protected folder

Every file under `~/.config/minsky/` is refused, whatever its name, in subfolders too. This is
decided by the folder, not by the list of names: a web server configuration there held two access
keys and matched no name. `~`, `$HOME`, `/Users/<name>`, a path relative to home, a `cd` or
`pushd` into the folder, braces and globs all count. So do `<` redirection, a `bash -c` payload and
`find -exec`. Two key files outside the folder are treated the same: `.htpasswd` and
`~/.local/state/minsky/cockpit-token`. A repository file with a matching name (an example, a
template) stays readable.

Allowed: `ls`, `stat`, `test -f`, `wc`, `grep -c`/`-q`/`-l`, capturing into a variable, writing
into the folder, and:

```bash
jq -r 'keys[]' <file.json>                        # key names only
minsky security check-credentials --quiet --file <file>   # exit 0 clean, 1 found
```

Those last two forms are allowed for every file check 1 covers.

Does NOT cover: a program that opens the file itself; `echo "$(cat ...)"`; `xargs`; `sh -c` inside `find -exec`; a path held in a variable (`for f in ...; do cat "$f"`) other than `$HOME` or `$XDG_CONFIG_HOME`; a search from a parent of the folder; wrappers with options of their own (`timeout -s`, `nice`); `case` arms; the native `Grep` tool.

## Check 2: secret-emitting scripts

A fixed list of scripts whose stdout is a credential by design (currently
`scripts/drizzle-config-loader.ts`, which prints a live database connection string). Invoking one
directly, through any interpreter or its own shebang, denies the same way a reader plus a secret
path does.

## Check 3: process listings that show argv

A process listing that requests the **argv** column (`ps` with no `-o`, or `-o` naming
`command`/`args`/`cmd`; `top -c`; `pgrep -a`). argv is world-readable, so a secret any process
passed as an argument lands in the output even though the command names no secret and no path.
Keyed on the COLUMN, and PIPELINE-scoped: a listing whose pipeline ends in a counting sink
(`| grep -c`, `| grep -q`, `| wc -l`) renders no row and is permitted.

## Check 4: vendor CLI environment dumps

A vendor CLI whose ordinary output is every environment variable WITH its value
(`railway variable`/`variables`, bare or `list`/`ls`, in every flag form). `--json` and
`-k`/`--kv` both document that they render raw values, and there is no keys-only flag. Keyed on
the value-dumping SUBCOMMAND, so `railway status`/`whoami`/`logs` stay allowed. PIPELINE-scoped
like check 3: a key-projecting stage (`| jq -r 'keys[]'`) or a counting sink permits it.

## Why it denies rather than shipping calibration-first

All four checks match a structured command string against a fixed list. There is no paraphrase
axis, so each extension needed no new guard and no calibration-first ladder.
