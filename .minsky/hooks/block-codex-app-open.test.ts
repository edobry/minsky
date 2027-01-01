/**
 * The guard against commands that raise the ChatGPT app (mt#7068).
 *
 * `open -g codex://…` took the operator's keyboard on three days although `-g`
 * asks for the background. Nothing here runs a command: the guard reads text.
 */

import { describe, expect, test } from "bun:test";
import { findCodexAppOpen, run } from "./block-codex-app-open";
import type { DispatchContext } from "./registry";
import type { ToolHookInput } from "./types";

const THREAD = "codex://threads/01a2b3e9-0209-7f73-85d7-31b169e54803";

const call = (command: unknown): ToolHookInput =>
  ({
    session_id: "made-up",
    tool_name: "Bash",
    tool_input: { command },
  }) as unknown as ToolHookInput;

const answer = (command: unknown) => run(call(command), {} as DispatchContext);

describe("refuses a command that raises the app", () => {
  test.each([
    ["an address in the background", `open -g ${THREAD}`],
    ["a quoted address", `open "${THREAD}"`],
    ["an address with a variable", 'open -g "codex://threads/$id"'],
    ["another spelling of the scheme", "open CODEX://new"],
    ["the other address form", "open -g chatgpt://open"],
    ["the option for an address", `open -u ${THREAD}`],
    ["the app by name", "open -a ChatGPT"],
    ["the app by name, joined flags", "open -ga ChatGPT"],
    ["the app by name, attached", "open -aChatGPT"],
    ["the app with its ending", "open -a 'ChatGPT.app'"],
    ["the app by its older name", "open -a Codex"],
    ["the app by id", "open -b com.openai.codex"],
    ["the app by path", "open /Applications/ChatGPT.app"],
    ["the app by path as the program", "open -a /Applications/ChatGPT.app/ notes.txt"],
    ["the app by a longer path", "open -a /Applications/ChatGPT.app/."],
    ["the app by a path with steps", "open /Applications/Utilities/../ChatGPT.app//"],
    ["the app as a file address", "open file:///Applications/ChatGPT.app/"],
    ["the app after another option with a value", "open --env A=1 -n -a ChatGPT"],
    ["an address for a named browser", `open -a Safari ${THREAD}`],
    ["an address after an app with an R", `open -aReminders ${THREAD}`],
    ["a full path to open", `/usr/bin/open -g ${THREAD}`],
    ["after a cd", `cd /tmp && open -g ${THREAD}`],
    ["in a loop", `for i in 1 2; do open -g ${THREAD}; sleep 1; done`],
    ["in the background", `(sleep 5; open -g ${THREAD}) &`],
    ["behind a wrapper", `nohup env A=1 open -g ${THREAD}`],
    ["in a shell", `bash -c 'open -g ${THREAD}'`],
    ["in a substitution", `echo "$(open -g ${THREAD})"`],
    ["from xargs", `echo ${THREAD} | xargs open -g`],
    ["through a workspace command", `minsky session exec --command "open -g ${THREAD}"`],
    ["a script that activates it", `osascript -e 'tell application "ChatGPT" to activate'`],
    ["a script by id", `osascript -e 'tell application id "com.openai.codex" to activate'`],
    [
      "a script in two parts",
      `osascript -e 'tell application "ChatGPT"' -e 'activate' -e 'end tell'`,
    ],
    [
      "a script that sets the front process",
      `osascript -e 'tell application "System Events" to set frontmost of process "ChatGPT" to true'`,
    ],
    ["a script that opens an address", `osascript -e 'open location "${THREAD}"'`],
    ["a JavaScript one", `osascript -l JavaScript -e 'Application("ChatGPT").activate()'`],
    [
      "a script by the app's path",
      `osascript -e 'tell application "/Applications/ChatGPT.app" to activate'`,
    ],
    [
      "a script by the app's path with colons",
      `osascript -e 'tell application "Macintosh HD:Applications:ChatGPT.app" to launch'`,
    ],
    [
      "a script that holds the app in a name",
      `osascript -l JavaScript -e 'const chat = Application("ChatGPT"); chat.activate()'`,
    ],
    [
      "a script that also asks another app",
      `osascript -e 'tell application "Finder" to get name' -e 'tell application "ChatGPT" to activate'`,
    ],
    [
      "a script piped from a here-document",
      `cat <<EOF | osascript\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "a script with a block inside the app's block",
      `osascript -e 'tell application "ChatGPT"' -e 'tell window 1' -e 'activate' -e 'end tell' -e 'end tell'`,
    ],
    [
      "a script after the block of another app has ended",
      `osascript -e 'tell application "ChatGPT"' -e 'tell application "Finder"' -e 'end tell' -e 'activate' -e 'end tell'`,
    ],
    [
      "a here-document inside a quoted substitution",
      `echo "$(osascript <<EOF\ntell application "ChatGPT" to activate\nEOF\n)"`,
    ],
    [
      "a here-document after a comment with an apostrophe",
      `# don't wait\nosascript <<EOF\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "the second here-document",
      `cat > a.txt <<A\ntext\nA\nosascript - <<-'B'\n\ttell application "ChatGPT" to activate\n\tB`,
    ],
    [
      "a here-document with a line like its end, but indented",
      `osascript <<EOF\n(*\n  EOF\n*)\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "a here-document piped through another program",
      `cat <<EOF 2> errors.txt | tee copy.txt | osascript\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "a script from input with its options after it",
      `osascript <<EOF -l JavaScript > out.txt\nApplication("ChatGPT").activate()\nEOF`,
    ],
    [
      "a comment behind the end word",
      `osascript <<EOF # not < this, nor > that\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "a comment with a script's option",
      `osascript <<EOF # -e 'return 1'\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "errors joined to the output in front of a pipe",
      `cat <<EOF 2>&1 | osascript\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "a sign inside quotes in front of a pipe",
      `sed 's/>/</' <<EOF | osascript\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "a sign inside quotes behind the end word",
      `sed <<EOF 's/>/</;s/|/;/' | osascript\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "a pipe on the next line",
      `cat <<EOF \\\n | osascript\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "a here-document in a group",
      `(osascript <<EOF)\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "a pipe that takes the errors too",
      `cat <<EOF |& osascript\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "another input beside it",
      `osascript <<EOF 3<&0\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "another file beside it",
      `osascript <<EOF 3< notes.txt\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "the output copied to itself in front of a pipe",
      `cat <<EOF >&1 | osascript\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "errors thrown away behind the end word",
      `osascript <<EOF 2>/dev/null\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "errors thrown away in front of it",
      `osascript 2>/dev/null <<EOF\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "errors thrown away in front of a dash",
      `osascript 2> /dev/null - <<EOF\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "all output of the script in a file",
      `osascript <<EOF &> out.txt\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "a file for input and output beside it",
      `osascript <<EOF 4<> notes.txt\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "a list of files as an argument in front of a pipe",
      `cat - <(ls) <<EOF | osascript\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "errors in a file with a blank in its name",
      `osascript 2>"my errors.txt" <<EOF\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "errors in a partly quoted file name",
      `osascript 2> /tmp/'a b'/"c d".txt <<EOF\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "errors in a file with an escaped blank",
      `osascript 2>my\\ errors.txt <<EOF\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "the same behind the end word",
      `osascript <<EOF 2>"my errors.txt"\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "errors joined to the output in front of it",
      `osascript 2>&1 <<EOF\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "all output in a file in front of it",
      `osascript &>out.txt <<EOF\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "output forced into a file in front of it",
      `osascript >|out.txt -l JavaScript <<EOF\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "another command in the background in front of it",
      `sleep 1 & osascript <<EOF\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "the last of two here-documents",
      `osascript <<A <<B\nreturn 1\nA\ntell application "ChatGPT" to activate\nB`,
    ],
    [
      "a script from input with a language",
      `osascript -l JavaScript <<EOF\nApplication("ChatGPT").activate()\nEOF`,
    ],
    [
      "a script from a here-document",
      `osascript <<'EOF'\ntell application "ChatGPT"\n  activate\nend tell\nEOF`,
    ],
  ])("%s", (_name, command) => {
    expect(findCodexAppOpen(command)).not.toBeNull();
  });
});

describe("lets everything else through", () => {
  test.each([
    ["a search for the address", 'grep -rn "codex://" scripts'],
    ["a printed command", `echo "open ${THREAD}"`],
    ["a commit message", `git commit -m "fix: never run open -g ${THREAD}"`],
    ["a file that holds the text", `cat > notes.md <<'EOF'\nopen -g ${THREAD}\nEOF`],
    ["a comment", `ls # open -g ${THREAD}`],
    ["an empty comment at the end", "ls #"],
    ["a quotation that never ends", "echo 'open"],
    ["a here-document that never ends", "osascript <<EOF"],
    ["a web page", "open https://example.com/codex://x"],
    ["a file", "open report.pdf"],
    ["another app", "open -a 'Google Chrome' https://chatgpt.com"],
    ["an app with a similar name", "open -a CodexBar"],
    ["an app with a similar path", "open /Applications/CodexBar.app"],
    ["a file inside the app", "open /Applications/ChatGPT.app/Contents/Info.plist"],
    ["showing the app in Finder", "open -R /Applications/ChatGPT.app"],
    ["showing the app in Finder, joined flags", "open -gR /Applications/ChatGPT.app"],
    ["a file with the app's name for another app", "open -aSafari ChatGPT"],
    ["a file with the app's name", "open -g ./Codex"],
    ["an app's name as the value of another option", "open --env ChatGPT notes.txt"],
    [
      "a printed note of several lines that shows a here-document",
      `echo 'Never do this:\nosascript <<EOF\ntell application "ChatGPT" to activate\nEOF'`,
    ],
    [
      "a commit message of several lines that shows a here-document",
      `git commit -m "docs: never do this\nosascript <<EOF\ntell application ChatGPT to activate\nopen location codex://x\nEOF"`,
    ],
    [
      "a script that raises another app inside a block for this one",
      `osascript -e 'tell application "ChatGPT"' -e 'tell application "Finder"' -e 'activate' -e 'end tell' -e 'end tell'`,
    ],
    ["arguments of another app", "open -a Terminal --args codex://x"],
    ["the queue command", "codex queue --thread x --message hello"],
    [
      "the send script",
      'bun message-codex.ts --area conductor --from me --message "open codex://"',
    ],
    ["a script on another app", `osascript -e 'tell application "Finder" to activate'`],
    [
      "a script that only reads",
      `osascript -e 'tell application "System Events" to get frontmost of process "ChatGPT"'`,
    ],
    ["a web page that ends like the app", "open https://example.com/downloads/ChatGPT.app"],
    [
      "a script that prints the verb",
      `osascript -e 'return running of application "ChatGPT"' -e 'return "open"'`,
    ],
    [
      "a script with the verb in a comment",
      `osascript -e 'get version of application "ChatGPT" -- never activate it'`,
    ],
    [
      "a script that reads the app and raises another",
      `osascript -e 'tell application "ChatGPT" to get version' -e 'tell application "Finder" to activate'`,
    ],
    [
      "a script file text next to a harmless script",
      `cat > notes.md <<'EOF'\ntell application "ChatGPT" to activate\nopen location "${THREAD}"\nEOF\nosascript -e 'tell application "Finder" to get name'`,
    ],
    [
      "a file written in front of a pipe",
      `cat <<EOF > notes.md | osascript\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "a file written later in a pipe",
      `cat <<EOF | sed s/a/b/ >> notes.md | osascript\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "input for a script that is given in the command",
      `osascript -e 'return 1' <<EOF\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "input for a script that is given after it",
      `osascript <<EOF -e 'return 1'\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "another command after an or",
      `cat <<EOF || osascript\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "a comment that names the program",
      `cat <<EOF # | osascript\ntell application "ChatGPT" to activate\nEOF`,
    ],
    ["input that is closed", `osascript <<EOF 0<&-\ntell application "ChatGPT" to activate\nEOF`],
    [
      "input that is taken from elsewhere",
      `osascript <<EOF <&3\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "output that goes to the errors in front of a pipe",
      `cat <<EOF >&2 | osascript\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "input that is closed with the other sign",
      `osascript <<EOF 0>&-\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "input that a text replaces",
      `osascript <<EOF <<<'return 1'\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "a here-document for another number",
      `osascript 3<<EOF -e 'return 1'\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "output moved with the other sign",
      `cat <<EOF 1<&2 | osascript\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "output forced into a file",
      `cat <<EOF >| notes.md | osascript\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "all output in a file",
      `cat <<EOF &>> notes.md | osascript\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "output that is closed",
      `cat <<EOF >&- | osascript\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "output in a file with a blank in its name",
      `cat >"my notes.md" <<EOF | osascript\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "a script file with a sign in its name",
      `osascript 'a > b.scpt' <<EOF\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "input for a script file that is named after it",
      `osascript <<EOF show.scpt\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "input that a later file replaces",
      `osascript <<EOF < show.applescript\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "input for a script file",
      `osascript show.scpt <<EOF\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "a harmless script on the line after",
      `cat <<EOF; osascript -e 'return 1'\ntell application "ChatGPT" to activate\nEOF`,
    ],
    [
      "a note that shows a here-document",
      `cat > notes.md <<'MD'\nosascript <<EOF\ntell application "ChatGPT" to activate\nEOF\nMD`,
    ],
    ["an unrelated word", "openssl version"],
  ])("%s", (_name, command) => {
    expect(findCodexAppOpen(command)).toBeNull();
  });
});

describe("the answer", () => {
  test("says why, what to use, and how an exception is made", () => {
    const reason = answer(`open -g ${THREAD}`)?.deny?.reason ?? "";

    expect(reason).toContain("-g");
    expect(reason).toContain("message-codex.ts");
    expect(reason).toContain("block-codex-app-open");
  });

  test("stays short for a long command", () => {
    const reason = answer(`open -g ${THREAD}?x=${"y".repeat(5000)}`)?.deny?.reason ?? "";

    expect(reason.length).toBeLessThan(900);
  });

  test("is empty for a call without a command", () => {
    expect(answer(undefined)).toBeNull();
    expect(answer("ls")).toBeNull();
  });
});
