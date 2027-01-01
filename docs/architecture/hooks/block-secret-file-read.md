# block-secret-file-read

Denies a command that would print a secret into the transcript.

- **Event / matcher:** `PreToolUse` on every tool that runs a shell command
  (`SHELL_COMMAND_TOOL_NAMES`), on the
  native `Read` tool (protected folder, key files and the explicit list of names, examples and
  public keys excepted), on the native `Grep` tool (a content search of those same files), and on
  Minsky's own two file readers and two searchers (`session_read_file`, `repo_read_file`,
  `session_grep_search`, `repo_search`), under any MCP server name.
- **Posture:** denies. Fails open on any error.
- **Override:** `MINSKY_ALLOW_SECRET_FILE_READ=1`, which covers all five checks.
- **Source:** `.minsky/hooks/block-secret-file-read.ts`. Its header records the incidents.

Do not answer a denial with a redaction filter
(`.minsky/rules/terminal-command-best-practices.mdc`).

For every check on a shell command, wrapper words (`sudo`, `command`, `exec`, `time`, `nohup`,
`nice`, `env`, `timeout`, `xargs`) and their own options are skipped on the way to the program:
`timeout -s KILL 5 cat <file>` is judged as `cat <file>`. `command -v name` runs nothing and passes.
A later stage behind `xargs` is never taken as a counting sink: its input becomes arguments, which
the program names in its error messages.

A relative path is resolved against the folder the command starts in: the harness's for `Bash` and
`Monitor`, and the `cwd` argument for a terminal tab opened with one. **Not seen:** a relative path
in a reused terminal tab, or under `session_exec`, that already stands in a protected folder.

## Check 1: reading a secret-bearing file

An emitting reader plus a known-secret-bearing path (`config.yaml`, `.env*`, `*.pem`,
`.mcp.json`, and so on) denies. Naming the path alone is fine.

A file is listed when **reading it emits a credential**. An earlier criterion, "holding secrets is
the file's whole purpose", excluded `.npmrc` and `.netrc`, which were already on the list, and is
why `.mcp.json` was not considered until it was added.

Narrowings:

- A grep PATTERN is not read as a path.
- A `sed`, `awk` or `gawk` SCRIPT is excused from ONE rule, the match on `credential` or
  `secret` in a name, when the guard finds no command in it that reads a file or runs a program:
  `sed -n '/removeCredential/,/^}/p' <source>` passes. The script's text is still matched against
  the files the guard names (`.env`, key files, `config.yaml` and the rest of the list above), so
  `sed -n '/\.pem/p' notes.md` is refused. Every other argument is matched as always, script
  files (`-f`, `--file`) included.
- A script is excused only when **all** of these hold, and is matched like any argument
  otherwise:
  - The program is the first word of its own command (after `;`, `&&` and `|` counts): no `sudo`,
    `xargs`, `VAR=value` or `do` before it.
  - The script is written as one single-quoted string, as its own word or joined to `-e`,
    `--expression=` or `--source=`. Not double-quoted, not unquoted, not two pieces joined.
  - It is certainly the script: the first word that is not an option, or the value of `-e`.
    Every option is one the guard knows (`-l`, `-W`, `--debug`, and `awk`'s `--assign` or
    `--field-separator` followed by a space are not), and no `-e` or `-f` comes after another
    argument. With several `-e`, each one passes.
  - Nothing is edited in place. `sed`'s `-i`, `-I` and `--in-place` in every form (`-i.bak`, `-ni`),
    and `gawk`'s `-i inplace` and `--include=inplace`, are never excused: the allowance is for
    reading source, and an edit goes through the edit tools. `sed -i '' 's/credential/x/' <source>`
    is refused. An `awk` or `gawk` program that writes with `>` or `>>` is never excused either.
  - Every word before it reaches the program as one word: no unquoted variable, brace, glob or
    redirect. No argument starts with `{`.
  - For `sed`, every word of the command is plain text or a quoted string without `$`, apart
    from output redirects such as `2>/dev/null`: no variable, glob or `)`. No word may turn into
    an option that way (`''-n`). GNU `sed` reads options also after the script. The same holds
    for `gawk` and `awk` when the program is given by `-e`, `--source` or `-f`.
  - It is not a bare path: letters, digits and `_ . , : = ^ + % @ ~ / -` alone, unless it ends
    in `/`, or in `/` and one letter, one digit, `=`, `gp`, `gi` or `gI`.
  - The command's quoting leaves no doubt: no blank other than space, tab and newline, no
    backslash or `$'…'` outside quotes, no `\"` inside double quotes, no backtick, `<<` or `>|`,
    no `$(…)` or `${…}` but a simple one, and no quote, backtick or backslash in a comment.
    Apart from the blanks, text inside single quotes does not count.
  - `sed`: the script holds no `[` and no backslash at all, and uses only addresses, braces,
    comments, labels and `s y a i c b t T p P d D g G h H n N x l q Q z =`, with no `w` or `e`
    flag on `s` and no newline inside an address, `s` or `y`. A script with `[` or a backslash is
    therefore matched like any argument, so the result depends on where the name stands: refused
    when the word that holds the name comes straight after a `/`.
    `sed -n '/removeCredential[[:space:]]/p' <source>` is refused and
    `sed -n '/\bremoveCredential/p' <source>` passes.
  - `awk`: no `getline`, `system`, `ARGV`, `ARGC`, `SYMTAB`, `FUNCTAB`, `ENVIRON`, `@`, single
    `|`, `<` (other than `<=`, or `<` before a bare number), `>` (other than `>=`, or `>` before a
    bare number that ends the comparison) or backslash at the end of a line.
- **Still matched is not the same as refused.** The whole script is judged as ONE path text, so it
  is refused only when that text looks like a secret path. Refused:
  `sed -n '/removeCredential/r x' notes.md`,
  `awk '/removeCredential/{print | "sort"}' notes.md`, `sed 'r /srv/app/.env' README.md`,
  `sed -n "/removeCredential/p" <source>` (double-quoted). Allowed: `sed 'r .env' README.md`. So
  "every file under `~/.config/minsky/` is refused" (below) does not hold for a file named INSIDE
  a script (`sed 'r ~/.config/minsky/local-mcp-token' README.md` is allowed), nor for one standing
  where the script goes. These holes are recorded in the open task on this guard's holes.
- **Refused on a source file?** Use the session read, search and search-and-replace tools, or run
  `sed` as the first word with its script in single quotes, name the files literally, keep the
  script to print, delete and substitute without `[` or a backslash and without `-i`, and drop
  `getline`, a single `|`, `<` and `>` from an `awk` program.
- A command that prints nothing has no allowance of its own, and in-place forms are never
  excused: `sed -i '' '.env'`, `sed -i '' '/srv/app/credentials/p'` and `sed 'config/secrets.yaml'`
  are refused. One class is left that passes although the guard on the main branch refused it: a
  path matched only by the `credential|secret` name, written where the script goes, in a command
  with no in-place option, and either ending like a script or holding a character that keeps it
  from being a bare path: `sed '/srv/app/credentials/p'`, `sed 'config/secrets backup.yaml'`,
  `sed 'config/secrets#1.yaml'`, `awk 'config/secrets[1].yaml'`. `sed` and `awk` read that word as
  a program there, so the file it names is not opened.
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

### Direct file reads

For `Read`, `session_read_file` and `repo_read_file`, the guard removes trailing slashes and
final `.` segments so that example, sample, template and public key suffixes still count.
It checks that spelling and a lowercase copy before resolving `..`, then checks the normalized
lowercase path. Any check can refuse the read. The refusal reports the original path. The
protected folder takes precedence over suffix exceptions. The guard does not follow symlinks.

### The Grep tool

Claude Code's `Grep` checks the supplied spelling without the extra lowercase and normalized
checks for direct reads. It refuses `output_mode: "content"` when `path`, `glob` or their
combination names a protected file, or when a search without `path` starts inside the
protected folder. The search `pattern` is never read as a path.
`output_mode: "files_with_matches"` (the default) and `"count"` print no line and pass. Examples,
templates and public keys outside protected locations pass when the supplied spelling ends
in the exempt suffix. A glob starting with `!` excludes what it names and is not judged.
A brace list (`{.env,.env.local}`) is judged by each alternative.

### Minsky's own file readers and searchers

Four Minsky tools return file content the way `Read` and `Grep` do, and are judged by the same
rule set as those two: the protected folder, the key files and the explicit list of names. The
name-resemblance pattern is left out, so a document whose name resembles a credential store (this
page, a `credentials/` source folder) opens. Examples, templates and public keys pass. Each tool is
judged by its own input fields and by nothing else; no field is read as a command, so a search for
the word `env` is a search.

- `session_read_file` (`sessionId`, `path`): refused when `path` names such a file. A relative
  path is taken from the workspace root, an absolute one as it is.
- `repo_read_file` (`path`): the same, with the path taken from the caller's directory.
- `session_grep_search` (`query`, `include_pattern`, `exclude_pattern`, `files_only`): refused
  when it returns lines (`files_only` not set) and `include_pattern` names such a file, also as one
  alternative of a brace list. A pattern that starts with `!`, and `exclude_pattern`, leave files
  out and are not judged. A search with no `include_pattern`, or of an ordinary folder, passes.
- `repo_search` (`pattern`, `path`): it always returns the matching lines, so it is refused when
  `path` explicitly names such a file. The guard reads the name after
  [Git pathspec modifiers](https://git-scm.com/docs/gitglossary#def_pathspec), including
  `:(top,literal)`, `:/` and `:(icase)`. It folds case for `icase` and reports the supplied
  pathspec. Exclusions such as `:/!path` and `:(top,exclude)path` pass. The search text
  `pattern` is never treated as a path. The guard does not enumerate files matched by a
  wildcard or directory search.

Does NOT cover: a program that opens the file itself; `echo "$(cat ...)"`; a path that reaches the
reader through the input of `xargs`; `sh -c` inside `find -exec`; a path held in a variable
(`for f in ...; do cat "$f"`) other than `$HOME` or `$XDG_CONFIG_HOME`; a search from a parent of
the file with nothing naming it, through the shell, the `Grep` tool or Minsky's searchers; a glob
with a wildcard in the name (`.env*`) in `Grep` or `session_grep_search`; `case` arms; any other
Minsky tool that returns file content.

## Check 2: secret-emitting scripts

A fixed list of scripts whose stdout is a credential by design (currently
`scripts/drizzle-config-loader.ts`, which prints a live database connection string). Invoking one
directly, through any interpreter or its own shebang, denies the same way a reader plus a secret
path does.

## Check 3: process listings that show argv

A process listing that requests the **argv** column (`ps` with no `-o`, or `-o` naming
`command`/`args`/`cmd`; `top -c`; `pgrep -a`; `pgrep` with both `-l` and `-f`, in any order,
bundled or apart), also inside a `bash -c` payload. argv is world-readable, so a secret any
process passed as an argument lands in the output even though the command names no secret and no
path. Keyed on the COLUMN, and
PIPELINE-scoped: a listing whose pipeline ends in a counting sink (`| grep -c`, `| grep -q`,
`| wc -l`) renders no row and is permitted. A sink written inside a `#` comment is not one. A
listing whose own output is thrown away (`pgrep -fl name >/dev/null`, also with `2>&1`) passes; one
sent to a file is refused, and so is one that only throws its errors away (`2>/dev/null`).

Refused though nothing is printed: a line of here-document text that begins with such a listing
(`ps aux` as the first words of a line written into a file). The guard reads the text of a
here-document as commands, because a here-document fed to a shell is commands.

On macOS `pgrep -l` prints the process name, and with `-f` the full argument list; `-a` there only
includes ancestors. `pgrep -f` alone (ids) and `pgrep -l` alone (ids and names) pass.

## Check 4: vendor CLI environment dumps

A vendor CLI whose ordinary output is every environment variable WITH its value
(`railway variable`/`variables`, bare or `list`/`ls`, in every flag form). `--json` and
`-k`/`--kv` both document that they render raw values, and there is no keys-only flag. Keyed on
the value-dumping SUBCOMMAND, so `railway status`/`whoami`/`logs` stay allowed. PIPELINE-scoped
like check 3: a key-projecting stage (`| jq -r 'keys[]'`) or a counting sink permits it.

## Check 5: dumps of the shell's environment

`env` or `printenv` with no program to run and no variable named prints every variable with its
value. That denies, also at the head of a pipeline (`env | grep X`, `env | sort`) and inside a
`bash -c` payload. A trailing `#` comment is not read as a program or a name. So does
`printenv NAME` when the name is a credential's: a part between underscores that is or ends in
`TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `APIKEY` or `CREDENTIAL`, or is `KEY`, `PAT`, `DSN`,
`BEARER` or `AUTHORIZATION`; a part `PWD` or `PASS` beside another part (`MYSQL_PWD`, not `PWD`);
or a connection-string name (`DATABASE_URL` anywhere in the name, `REDIS_URL`, `SUPABASE_DB_URL`).
The plural `TOKENS` is a count (`MAX_OUTPUT_TOKENS`) and passes, and so does `SUPABASE_URL`, the
project's public address.

Allowed, because nothing of the environment is printed: `env` as a wrapper
(`env NAME=value program`, `env -u NAME program`, `env -S 'program args'`, `/usr/bin/env bun ...`),
`env -i`, a pipeline that reaches a counting sink (`env | grep -c '^NAME='`, `env | wc -l`),
output sent to a file by the dump or by a later stage (`env | sort > file`), a later stage that is
a login reading the secret from its input (`docker login --password-stdin`,
`gh auth login --with-token`), a sink or a redirect outside a `bash -c` payload
(`bash -c 'env' | wc -l`), capture into a variable, `printenv NAME` for any other name, and the
text `#!/usr/bin/env` in a file or a here-document. To look without printing a value:

```bash
[ -n "$NAME" ] && echo present                 # set or not
env | grep -c '^NAME='                         # count, not the line
awk 'BEGIN { for (k in ENVIRON) print k }'     # names only
```

Does NOT cover: `export` with or without `-p`, `set` with no arguments, `declare -p`, `declare -x`
and `typeset`, which print the same content; a dump inside a command substitution that is then
printed (`echo "$(env)"`) or inside a process substitution (`diff <(env) file`); a secret variable
written into output (`echo "$NAME"`); another program printing its own environment
(`docker exec ... env`, `ssh host env`); a later read of a file the dump was sent to; `printenv` of
a credential under a name the list does not know (`DIRECT_URL`).

Refused though nothing secret is printed. Each of these passed before check 5 existed and is
accepted as it is; the override covers every one:

- A names-only filter after the dump (`env | cut -d= -f1`). On purpose: a line of a multi-line
  value that holds no `=` is printed whole. The names-only form that passes is the `awk` line above.
- A group before a sink or a redirect (`{ env; echo; } | wc -l`, `(env; ls) > file`). The guard
  splits a command at `;` before it looks for the sink, and telling a group from two commands
  needs a shell parser it does not have. Without the group, the same pipeline passes.
- A `case` arm `env)` alone on its line. A closing parenthesis also ends a subshell
  (`(cd dir; env)`), which does print; the guard cannot tell the two apart and refuses both. With
  the arm's body on the same line it passes.
- A named secret piped to a program that prints nothing but is not a login
  (`printenv NAME | pbcopy`). The guard knows no list of programs that swallow their input.
- `printenv` of a variable that only has a credential's word in its name and holds none. The
  name is all the guard can see.

## Why it denies rather than shipping calibration-first

All five checks match a structured command string, or a tool input, against a fixed list. There is
no paraphrase axis, so each extension needed no new guard and no calibration-first ladder.
