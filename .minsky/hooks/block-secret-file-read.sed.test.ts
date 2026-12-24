/**
 * How the secret-file-read guard reads a `sed` or `awk` script argument
 * (mt#6403): the script is not a file path, unless it can open a file.
 *
 * Command texts only. No test runs a command or reads a file.
 */
import { describe, test, expect } from "bun:test";
import { findSecretReads } from "./block-secret-file-read";

const RESOLVER = "packages/domain/src/ai/credential-resolver.ts";
const LIFECYCLE = "packages/domain/src/credentials/lifecycle.ts";
const SOURCE = "packages/domain/src/x.ts";

const denied = (command: string): boolean => findSecretReads(command).length > 0;

describe("mt#6403 — a sed or awk script is not a file path", () => {
  test.each([
    // AT1: the literal spec command. Its script names nothing secret.
    `sed -i 's/a/b/' ${RESOLVER}`,
    // AT2
    `sed -n '/removeCredential/,/^}/p' ${LIFECYCLE}`,
    `sed -e '/removeCredential/p' -n ${LIFECYCLE}`,
    `sed -ne '/removeCredential/p' ${LIFECYCLE}`,
    `sed -n -e'/removeCredential/p' ${LIFECYCLE}`,
    `cd "$(git rev-parse --show-toplevel)" && sed -n '/removeCredential/p' ${LIFECYCLE}`,
    `sed -n '/removeCredential/p' ${LIFECYCLE} # the lifecycle`,
    `sed --expression='/removeCredential/p' ${LIFECYCLE}`,
    `sed -n '/removeCredential/{p;q}' ${LIFECYCLE}`,
    `sed -n '/removeCredential/p' ${LIFECYCLE} 2>/dev/null`,
    `sed -n '/removeCredential/p' ${LIFECYCLE} > /tmp/out.txt 2>&1`,
    `sed "-n" '/removeCredential/p' "${LIFECYCLE}"`,
    `awk '/removeCredential/,/^}/' ${LIFECYCLE}`,
    `awk -F: '/removeCredential/{print $1}' ${LIFECYCLE}`,
  ])("allows %s", (command) => {
    expect(denied(command)).toBe(false);
  });

  // Only a script that READS is excused: an edit goes through the edit tools.
  // Refused as on main, though none of these prints.
  test.each([
    `sed -i 's/foo/resolveCredential/' ${RESOLVER}`,
    `sed -i 's/resolveCredential/foo/' ${SOURCE}`,
    `sed -i '' 's/resolveCredential/foo/g' ${SOURCE}`,
    `sed -i.bak 's/resolveCredential/foo/' ${SOURCE}`,
    `sed -i '/credential/d' ${SOURCE}`,
    `sed -ni '/credential/p' ${SOURCE}`,
    `sed --in-place '/credential/d' ${SOURCE}`,
    `gawk -i inplace '{gsub(/oldCredential/, "x")}1' ${SOURCE}`,
    `gawk --include=inplace '{gsub(/oldCredential/, "x")}1' ${SOURCE}`,
    "sed -i '' '/srv/app/credentials/p'",
    "sed -n -i '' '/srv/app/credentials/p'",
    "sed -iI '' '/srv/app/credentials/p'",
    "sed -i.bakI '' '/srv/app/credentials/p'",
    "sed -I '' '/srv/app/credentials/p'",
    "sed --in-place=.bak '/srv/app/credentials/p'",
    "sed '/srv/app/credentials/p' -i",
    "sed -i '' 'config/secrets backup.yaml'",
    "sed -i '' 'config/secrets#1.yaml'",
    "sed -i '' 'config/credentials!.json'",
    "sed -i '' 'config/secrets[1].yaml'",
    // `gawk` goes on reading options after a `-e` program.
    "gawk -e '/srv/app/credentials/p' ''-i inplace notes.md",
    "gawk -e '/srv/app/credentials/p' $X notes.md",
  ])("does not excuse an in-place command: %s", (command) => {
    expect(denied(command)).toBe(true);
  });

  // A bracket or a backslash can end a section for sed and not for a reader of
  // the text, so a sed script holding one is not excused.
  test.each([
    "sed '/[\\][:x]/p\nr config/credentials.json\n#:]]/p' README.md",
    "sed '/[\\][.x]/p\nr config/credentials.json\n#.]]/p' README.md",
    "sed '/[\\][=x]/p\nr config/credentials.json\n#=]]/p' README.md",
    "sed '\\,[\\][:x],p\nr config/credentials.json\n#:]],p' README.md",
    "sed 's/[\\][:x]//;e cat config/credentials.json #:]]/x/' README.md",
    `sed -n '/removeCredential\\b/p' ${SOURCE}`,
  ])("does not excuse a bracket or a backslash: %j", (command) => {
    expect(denied(command)).toBe(true);
  });

  // Not excused is not refused: the text is matched like any argument.
  test.each([
    `sed -n '/[[:space:]]removeCredential/p' ${SOURCE}`,
    `sed -n '\\|credentials/x|p' ${LIFECYCLE}`,
  ])("matches such a script as an argument, and this one names no secret: %s", (command) => {
    expect(denied(command)).toBe(false);
  });

  // Scripts the review of this change named: none opens a file or runs a command.
  test.each([
    `sed '/resolveCredential/a import x' ${SOURCE}`,
    `sed '/x/a credentialStore' ${SOURCE}`,
    `sed -n '/removeCredential/b' notes.md`,
    `sed -n '/removeCredential/{s/a/b/;t done;p;:done}' ${SOURCE}`,
    `sed ':a;/removeCredential/{N;ba};T;p' ${SOURCE}`,
    `awk 'NR<=50 && /resolveCredential/' ${SOURCE}`,
    `awk '/foo/ || /removeCredential/' ${SOURCE}`,
    `awk '/removeCredential/ && NR < 50' ${SOURCE}`,
    `awk '/removeCredential/{print $(NF-1)}' ${SOURCE}`,
    `awk '{sub(/oldCredential/,"x");print}' ${SOURCE}`,
  ])("allows %s", (command) => {
    expect(denied(command)).toBe(false);
  });

  // Each of these prints a secret file and was allowed by an earlier form of
  // this change while the guard on main refused it.
  test.each([
    // A word other than the script was taken for it.
    "sed '' /srv/app/.env",
    'sed "" certs/server.pem',
    "sed -l p certs/server.pem",
    "sed p -e certs/server.pem",
    "awk --field-separator 1 .env",
    "awk --assign 1 certs/server.pem",
    "sed --expression= '/srv/app/.env'",
    // Quoting that the tokeniser pairs differently from the shell.
    "awk '/it'\\''s/' certs/server.pem; echo 'done'",
    'awk "/\\"/" certs/server.pem; echo "done"',
    "awk -F\\' '{print $2}' certs/server.pem; echo 'ok'",
    "cat notes.md \\; sed '/srv/app/.env'",
    "cat >| sed '/srv/app/.env'",
    // A redirect glued to the script.
    "sed b</srv/app/.env",
    'sed "s/a/b/;b"</srv/app/.env',
    'sed "# note"</srv/app/.env',
    // Brace lists the shell expands into file names.
    "sed {b,~/.config/minsky/config.yaml}",
    "awk {'{print $0}',~/.config/minsky/config.yaml}",
    "awk {'1;',$HOME/.netrc}",
    "awk {1,certs/server.pem}''",
    "awk {1,certs/server.pem}>&2",
    "awk 1${IFS}certs/server.pem",
    "awk 1&{cat,certs/server.pem}",
    // Words of the program hidden from a text test.
    "awk 'BEGIN{sys''tem(\"cat /srv/app/.netrc\")}'",
    "awk $'BEGIN{sys\\x74em(\"cat /srv/app/.env\")}'",
    'gawk \'BEGIN{SYMTAB["AR" "GV"][1]="/srv/app/.env"; SYMTAB["AR" "GC"]=2} 1\' x',
    // A value joined to its option from two quoted pieces.
    "sed -e\"r \"'/srv/app/.env' README.md",
    "sed --expression=\"r \"'/srv/app/.env' README.md",
    'awk --source="BEGIN{system(\\"cat "\'/srv/app/.env\' x',
    // A newline, or a variable, inside `s`.
    "sed ':a;s#x#y\nr /srv/app/.netrc\n#' README.md",
    'sed "s,.*,cat /srv/app/.netrc$E," README.md',
  ])("still refuses, as main does: %s", (command) => {
    expect(denied(command)).toBe(true);
  });

  // The shell splits words on space, tab and newline only.
  test.each([
    "awk -F\u00a0 '1' 'certs/server.pem'",
    "awk -F\u000c '1' 'certs/server.pem'",
    "awk -F\u3000 '1' 'certs/server.pem'",
    "sed \r '/srv/app/.env'",
    "sed -e\u000c '/srv/app/.env'",
    "awk -F\u00a0 '1' 'config/secrets.yaml'",
    // BSD sed reads a label to the end of the line, so `a\` joins the label and
    // the next line runs.
    "sed ':x;a\\\nr /srv/app/.env' README.md",
    "sed ':x;i\\\nr /srv/app/.env' README.md",
    "sed ':a;N;$!ba;a\\\nr /srv/app/.env' README.md",
    "sed 'b;a\\\nr /srv/app/.env' README.md",
    "sed ':x;a\\\nr /srv/app/secrets.yaml' README.md",
    "sed ':x;/a\\\nr /srv/app/secrets.yaml/p' README.md",
    // GNU sed reads an option anywhere, and then the quoted path is a file.
    "sed 'certs/server.pem' ''-ep",
    "sed 'certs/server.pem' \"\"-ep",
    "sed 'certs/server.pem' $E-ep",
    "sed 'certs/server.pem' ''{-ep,x}",
    "sed 'certs/server.pem' $X",
    "sed 'certs/server.pem' \"$X\"",
    "sed 'certs/server.pem' *",
    "echo -ep | xargs sed 'certs/server.pem'",
    "sed 'credentials.yaml' ''-ep",
    "sed '/srv/app/credentials/p' ''-ep",
    "sed '/srv/app/credentials/p' \"\"-ep",
    "sed '/srv/app/credentials/p' $E-ep",
    "sed '/srv/app/credentials/p' $X",
    "sed '/srv/app/credentials/p' \"$X\"",
    "sed '/srv/app/credentials/p' *",
    "sed '/srv/app/credentials/p' -e p",
    "echo -ep | xargs sed '/srv/app/credentials/p'",
    // `''` is the script to GNU sed, and `--debug` prints each line of the file.
    "sed --debug -i '' '/srv/app/.env'",
    "sed --debug -i '' '/srv/app/credentials/p'",
    // A path standing where the script goes.
    "sed '/srv/app/.env'",
    "sed -i '' '/srv/app/.env'",
    "awk 'certs/server.pem'",
    "sed -n '/\\.pem/p' notes.md",
    "sed 'credentials.yaml'",
    "sed -i '' 'config/secrets.yaml'",
    "sed -i '' '/srv/app/credentials'",
    "sed -i '' '/srv/app/credentials/2024'",
  ])("refuses, as main does: %j", (command) => {
    expect(denied(command)).toBe(true);
  });

  // Harmless, and refused all the same: a script is passed over only when it is
  // one single-quoted string and the command's quoting leaves no doubt.
  test.each([
    `LC_ALL=C sed -n '/removeCredential/p' ${SOURCE}`,
    `sed -n '/removeCredential/p' "$FILE"`,
    `sed -n '/removeCredential/p' src/*.ts`,
    `sed -n /removeCredential/p ${SOURCE}`,
    `sed -n -e/removeCredential/p ${SOURCE}`,
    `sed -n "/removeCredential/p" ${SOURCE}`,
    `sed -l 5 -n '/removeCredential/p' ${SOURCE}`,
    `awk --assign x=1 '/removeCredential/' ${SOURCE}`,
    `echo \\; sed -n '/removeCredential/p' ${SOURCE}`,
    `sed -n $FLAGS '/removeCredential/p' ${SOURCE}`,
    `sed -n '/removeCredential/p' {a,b}.ts`,
  ])("refuses a form it cannot vouch for: %s", (command) => {
    expect(denied(command)).toBe(true);
  });

  // Every example the guard's page gives.
  test.each([
    "sed -n '/removeCredential/r x' notes.md",
    `awk '/removeCredential/{print | "sort"}' notes.md`,
    "sed 'r /srv/app/.env' README.md",
    `sed -n "/removeCredential/p" ${SOURCE}`,
    "sed -i '' 's/a/b/' /srv/app/.env",
    "sed -i '' '.env'",
    "sed 'config/secrets.yaml'",
    "sed -n '/\\.pem/p' notes.md",
    `sed -n '/removeCredential[[:space:]]/p' ${SOURCE}`,
  ])("the page's refused example: %s", (command) => {
    expect(denied(command)).toBe(true);
  });

  test.each([
    `sed -n '/removeCredential/,/^}/p' ${LIFECYCLE}`,
    "sed 'r .env' README.md",
    `sed -n '/\\bremoveCredential/p' ${SOURCE}`,
  ])("the page's allowed example: %s", (command) => {
    expect(denied(command)).toBe(false);
  });

  // `>` in an awk program writes a file, so such a program is not excused.
  test.each([
    `awk '{print > "config/credentials.json"}' x`,
    `awk 'BEGIN{printf "" > "config/credentials.json"}'`,
    `awk '{print >> "config/credentials.json"}' x`,
    `awk 'BEGIN{f="config/credentials.json"} {print > f}' x`,
    `gawk '{print > "config/credentials.json"}' x`,
    // A number that is only the start of the file name.
    `awk '{print > 5 "config/credentials.json"}' x`,
    `awk '{print > 1 ? "config/credentials.json" : "y"}' x`,
  ])("does not excuse an awk program that writes: %s", (command) => {
    expect(denied(command)).toBe(true);
  });

  test.each([
    `awk '/removeCredential/ && $1 > 5' ${SOURCE}`,
    `awk '$1 >= 10 && /removeCredential/' ${SOURCE}`,
    `awk 'NR>10{print} /removeCredential/' ${SOURCE}`,
  ])("allows an awk comparison with a number: %s", (command) => {
    expect(denied(command)).toBe(false);
  });

  // Still refused on a source file: a single `|` may be a pipe to a command, and
  // telling it from a regex alternation needs an awk parser.
  test("refuses an awk alternation beside a pattern that names a credential", () => {
    expect(denied(`awk '/a|b/ || /removeCredential/' ${SOURCE}`)).toBe(true);
  });

  // KNOWN AND ALLOWED TODAY, before and after mt#6403: a file named INSIDE a
  // script is judged only as part of the whole script text. mt#6273, the open
  // task on this guard's holes, repairs these; flip them there.
  test.each([
    "sed 'r .env' README.md",
    "sed 'r secrets.yaml' README.md",
    `awk 'BEGIN{while((getline l < ".env")>0) print l}'`,
    "sed 'r ~/.config/minsky/local-mcp-token' README.md",
    `awk "{print $(NF;cat /srv/app/.env)}"`,
  ])("known hole, allowed today: %s", (command) => {
    expect(denied(command)).toBe(false);
  });

  // AT3: printing a real secret file stays refused.
  test.each([
    "~/.config/minsky/config.yaml",
    "~/.config/minsky/local-mcp-token",
    ".env",
    "certs/server.pem",
    ".mcp.json",
  ])("still refuses a print of %s", (file) => {
    expect(denied(`sed -n '1,5p' ${file}`)).toBe(true);
    expect(denied(`sed -n '/x/p' ${file}`)).toBe(true);
    expect(denied(`sed -n '/removeCredential/p' ${file}`)).toBe(true);
    expect(denied(`sed -e p ${file}`)).toBe(true);
    expect(denied(`sed -i 's/a/b/' ${file}`)).toBe(true);
    expect(denied(`awk '/x/' ${file}`)).toBe(true);
  });

  test.each([
    "sed -f ~/.config/minsky/config.yaml README.md",
    "sed -f .env README.md",
    "sed -nf certs/server.pem README.md",
    "sed --file=.mcp.json README.md",
    "sed --file .env README.md",
    "sed -f ~/.config/minsky/local-mcp-token README.md",
    "sed -nf ~/.config/minsky/local-mcp-token README.md",
    "sed -f~/.config/minsky/local-mcp-token README.md",
    "sed --file=~/.config/minsky/local-mcp-token README.md",
    "awk -f ~/.config/minsky/local-mcp-token README.md",
    "awk --file=~/.config/minsky/local-mcp-token README.md",
  ])("still refuses a script file that is a secret: %s", (command) => {
    expect(denied(command)).toBe(true);
  });

  // A script that can open a file or run a command is matched as before.
  test.each([
    "sed -n '1r /srv/app/.env' README.md",
    "sed '/x/R /srv/app/.env' README.md",
    "sed -e 'r /srv/app/.env' README.md",
    "sed -n 's/a/b/w /srv/app/.env' README.md",
    "sed '1e cat /srv/app/.env' README.md",
    "sed -n '/[/]/r /srv/app/.env' README.md",
    "sed 's/a/cat \\/srv\\/app/e;r /srv/app/.env' README.md",
    "sed -n 's/x/cat/e # /srv/app/.env' README.md",
    "sed -n 'w /srv/app/.env' README.md",
    "sed -n 'W /srv/app/.env' README.md",
    "sed -n 'p;r /srv/app/.env' README.md",
    "sed '/x/{p;r /srv/app/.env' -e '}' README.md",
    "sed -n 'p\nr /srv/app/.env' README.md",
    "sed '1a text\nr /srv/app/.env' README.md",
    "sed ':a;r /srv/app/.env' README.md",
    "sed 'b end;r /srv/app/.env' README.md",
    // The shell closes the quote and adds a newline, so `r` is a command.
    "sed '1a x'$'\\n''r /srv/app/.env' README.md",
    "sed '#'$'\\n''r /srv/app/.env' README.md",
    // A shell variable can hold that newline.
    'sed "1a x${NL}r /srv/app/.env" README.md',
    'sed "1a x$NL r /srv/app/.env" README.md',
    'sed "#${NL}r /srv/app/.env" README.md',
    `awk 'NR<=5 {print | "cat /srv/app/.env"}'`,
    `awk '1 || 1 {"cat /srv/app/.env" |& x}'`,
    "awk <1 '{print}' /srv/app/.env",
    "awk 0</srv/app/.env '{print}'",
    "awk NR<3/../srv/app/.env",
    // Only the field `$(NF)` is set aside, not a shell substitution that begins so.
    `awk "/removeCredential/{print $(NF;x)}" notes.md`,
    `awk {x"(",/srv/app/.netrc}`,
    `awk {/srv/app/.netrc,";"}`,
    `awk 'BEGIN { while ((getline l < "/srv/app/.env") > 0) print l }'`,
    `awk 'BEGIN { system("cat /srv/app/.env") }'`,
    `awk 'BEGIN { "cat /srv/app/.env" | getline l; print l }'`,
    `awk 'BEGIN { ARGV[1] = "/srv/app/.env"; ARGC = 2 } 1'`,
    "awk --unknown-flag /srv/app/.env",
    "awk {1,/srv/app/.netrc}",
    "sed -n {p,/srv/app/.netrc}",
    "sed --expr=p /srv/app/.env",
    "sed -n -- p .env",
    "awk -f prog.awk /srv/app/.env",
    "awk < /srv/app/.env '{print}'",
    "sed -n p < .env",
  ])("still refuses %s", (command) => {
    expect(denied(command)).toBe(true);
  });
});
