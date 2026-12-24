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
    // AT1: the literal spec command, and the in-place shapes that were refused.
    `sed -i 's/a/b/' ${RESOLVER}`,
    `sed -i 's/foo/resolveCredential/' ${RESOLVER}`,
    `sed -i 's/resolveCredential/foo/' ${SOURCE}`,
    `sed -i '' 's/resolveCredential/foo/g' ${SOURCE}`,
    `sed -i.bak 's/resolveCredential/foo/' ${SOURCE}`,
    `sed -i .bak 's/resolveCredential/foo/' ${SOURCE}`,
    `sed -i '/credential/d' ${SOURCE}`,
    `true && sed -i 's/clientSecret/x/' ${SOURCE}; echo ok`,
    // AT2
    `sed -n '/removeCredential/,/^}/p' ${LIFECYCLE}`,
    `sed -e '/removeCredential/p' -n ${LIFECYCLE}`,
    `sed -ne '/removeCredential/p' ${LIFECYCLE}`,
    `sed -n -e/removeCredential/p ${LIFECYCLE}`,
    `sed --expression='/removeCredential/p' ${LIFECYCLE}`,
    `sed -n '/removeCredential/{p;q}' ${LIFECYCLE}`,
    `sed -n '\\|credentials/x|p' ${LIFECYCLE}`,
    `sed -n '/\\.pem/p' ${SOURCE}`,
    `awk '/removeCredential/,/^}/' ${LIFECYCLE}`,
    `awk -F: '/removeCredential/{print $1}' ${LIFECYCLE}`,
    `gawk -i inplace '{gsub(/oldCredential/, "x")}1' ${SOURCE}`,
  ])("allows %s", (command) => {
    expect(denied(command)).toBe(false);
  });

  // Scripts the review of this change named: none opens a file or runs a command.
  test.each([
    `sed -i '/resolveCredential/a import x' ${SOURCE}`,
    `sed -i '/resolveCredential/i\\ const y = "z";' ${SOURCE}`,
    `sed -i '/resolveCredential/c\\\nreplaced' ${SOURCE}`,
    `sed -i '/x/a credentialStore' ${SOURCE}`,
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

  // Every example the guard's page gives.
  test.each([
    "sed -n '/removeCredential/r x' notes.md",
    `awk '/removeCredential/{print | "sort"}' notes.md`,
    "sed 'r /srv/app/.env' README.md",
  ])("the page's refused example: %s", (command) => {
    expect(denied(command)).toBe(true);
  });

  test.each([`sed -n '/removeCredential/,/^}/p' ${LIFECYCLE}`, "sed 'r .env' README.md"])(
    "the page's allowed example: %s",
    (command) => {
      expect(denied(command)).toBe(false);
    }
  );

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
