/**
 * Which argument of a `sed` or `awk` command is a script that opens no file,
 * for `block-secret-file-read` (mt#6403).
 *
 * The script is program text, not a file, so an address or a substitution that
 * says "credential" is not a read of one. Such a script is excused from ONE
 * rule only, the match on a name that resembles a secret's: the caller still
 * matches it against every path it names outright (`.env`, a key file), so a
 * file mistaken for a script is refused if it is one of those.
 *
 * A script CAN open a file (`r /x/.env`, `getline < ".env"`), so it is excused
 * only when ALL of these hold, and is matched as before otherwise:
 *   - the command's quoting is one the guard's segment splitter and tokeniser
 *     pair the way the shell does (`hasPlainQuoting`);
 *   - the word is written as one single-quoted string, which the shell passes
 *     on unchanged;
 *   - it is certainly the script, not a file or an option's value, and for
 *     `sed` no other word can turn out to be an option;
 *   - it is not a bare path;
 *   - nothing in the program text reads a file or runs a command.
 *
 * Pure string tests: nothing is read or run.
 */

/** Index past the closing `delimiter` on the same line, or -1. */
function endOfSection(script: string, from: number, delimiter: string): number {
  const end = script.indexOf(delimiter, from);
  return end === -1 || script.slice(from, end).includes("\n") ? -1 : end + 1;
}

/** Index past a sed address at `from`; `from` when there is none, -1 when unreadable. */
function endOfSedAddress(script: string, from: number): number {
  if (script.charAt(from) === "/") {
    const end = endOfSection(script, from + 1, "/");
    if (end === -1) return -1;
    return end + (/^[IM]*/.exec(script.slice(end))?.[0].length ?? 0);
  }
  return from + (/^(\$|\d+(~\d+)?|[+~]\d+)?/.exec(script.slice(from))?.[0].length ?? 0);
}

/**
 * Does every command of this sed script read no file and run nothing? `r`, `R`,
 * `w`, `W`, `e` and the `w`/`e` flags of `s` are not in the list, and neither is
 * anything else this does not know. The text of `a`, `i`, `c`, a label and a
 * comment is passed over.
 *
 * A script holding `[` or a backslash is never judged file-free: with either,
 * sed can end a section, or join a line to the next, where a reader of the text
 * does not.
 */
function isFileFreeSedScript(script: string): boolean {
  if (/[[\\]/.test(script)) return false;
  const skip = (from: number, pattern: RegExp): number =>
    from + (pattern.exec(script.slice(from))?.[0].length ?? 0);
  let i = 0;
  while ((i = skip(i, /^[\s;}]*/)) < script.length) {
    if (script.charAt(i) === "#") {
      i = skip(i, /^[^\n]*/);
      continue;
    }
    i = endOfSedAddress(script, i);
    if (i !== -1 && script.charAt(i) === ",") i = endOfSedAddress(script, i + 1);
    if (i === -1) return false;
    i = skip(i, /^[ \t!]*/);
    const command = script.charAt(i++);
    if (command === "{") continue;
    if (/^[aic]$/.test(command)) {
      // The text runs to the end of the line.
      i = skip(i, /^[^\n]*/);
      continue;
    }
    if (/^[btT:]$/.test(command)) i = skip(i, /^[ \t]*[^ \t;\n}]*/);
    else if (command === "s" || command === "y") {
      const delimiter = script.charAt(i);
      if (/^\s?$/.test(delimiter)) return false;
      i = endOfSection(script, i + 1, delimiter);
      if (i !== -1) i = endOfSection(script, i, delimiter);
      if (i === -1) return false;
      if (command === "s") i = skip(i, /^[gpiImM0-9]*/);
    } else if (/^[lqQ]$/.test(command)) i = skip(i, /^[ \t]*\d*/);
    else if (!/^[pPdDgGhHnNxz=]$/.test(command)) return false;
    i = skip(i, /^[ \t]*/);
    if (!/^[;\n}#]?$/.test(script.charAt(i))) return false;
  }
  return true;
}

/**
 * Can this awk program neither read a file it names nor run a command? `||`,
 * `<=` and `<` before a bare number are ordinary awk and are set aside first.
 * A backslash before a newline is refused: it may split a word below in two.
 */
function isFileFreeAwkProgram(program: string): boolean {
  // `>` writes to the file named after it. It is a comparison when a bare number
  // follows and ends there: `> 5 "x"` and `> 1 ? "x" : "y"` go on to name a file.
  const rest = program.replace(
    /\|\||<=|>=|<(?=\s*\d+(?![\w./-]))|>(?=\s*\d+\s*(?:$|[)};{&|\n#]))/g,
    " "
  );
  return !/getline|system|ARGV|ARGC|SYMTAB|FUNCTAB|ENVIRON|[<>|@]|\\\n/.test(rest);
}

/** A substitution with nothing in it that could change how the rest is quoted. */
const PLAIN_SUBSTITUTION = /^\$\([^'"`()\\#]*\)/;

/**
 * Is this command quoted in a way the splitter and tokeniser pair as the shell
 * does? Neither knows escapes, comments, heredocs or `$'…'`, and after one of
 * those a "script" may really be a file name. Anything doubted is `false`.
 */
export function hasPlainQuoting(command: string): boolean {
  // The shell splits words on space, tab and newline; the tokeniser also splits
  // on every other blank (form feed, carriage return, a no-break space).
  if (/[^\S \t\n]/.test(command)) return false;
  let quote = "";
  for (let i = 0; i < command.length; i++) {
    const ch = command.charAt(i);
    if (quote === "'") {
      if (ch === "'") quote = "";
      continue;
    }
    const rest = command.slice(i);
    if (ch === "$" && /^\$[({]/.test(rest)) {
      const whole = PLAIN_SUBSTITUTION.exec(rest) ?? /^\$\{\w+\}/.exec(rest);
      if (!whole) return false;
      i += whole[0].length - 1;
    } else if (ch === "`") return false;
    else if (quote === '"') {
      if (rest.startsWith("\\\\")) i++;
      else if (rest.startsWith('\\"')) return false;
      else if (ch === '"') quote = "";
    } else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "\\" || /^(\$['"]|<<|>\|)/.test(rest)) return false;
    else if (ch === "#" && /^$|[\s;|&()]$/.test(command.charAt(i - 1))) {
      const comment = /^[^\n]*/.exec(rest)?.[0] ?? "";
      if (/['"`\\]/.test(comment)) return false;
      i += comment.length - 1;
    }
  }
  return quote === "";
}

/** A word the shell passes on as written: exactly one single-quoted string. */
const SINGLE_QUOTED = /^'[^']*'$/;

/** A word that stays ONE word and no redirect, whatever the shell does to it. */
const ONE_WORD = /^(?:'[^']*'|"(?:[^"$`\\]|\$\w+|\$\{\w+\})*"|[\w.,:=/^+%@~-])*$/;

/** A word whose value is all here: no variable, brace, glob or redirect. */
const FIXED_WORD = /^(?:'[^']*'|"[^"$`\\]*"|[\w.,:=/+%@~-])*$/;

/** `2>/dev/null`, `2>&1`, `>out`: the shell takes it away from the program. */
const OUTPUT_REDIRECT = /^(?:\d|&)?>{1,2}(?:&\d|[\w./~-]*)$/;

/**
 * Could a word of this `sed` command reach sed as an option the reading below
 * does not see? GNU sed reads options anywhere, also after the script, and one
 * such as `-e` makes the script a file.
 */
function mayHideAnOption(raw: string[], args: string[]): boolean {
  for (const [i, word] of raw.entries()) {
    if (word.startsWith("#")) return false;
    if (OUTPUT_REDIRECT.test(word)) continue;
    if (!FIXED_WORD.test(word)) return true;
    const value = word.replace(/'([^']*)'|"([^"]*)"/g, "$1$2");
    if (value.startsWith("-") && !args[i]?.startsWith("-")) return true;
  }
  return false;
}

/**
 * Only characters a file name is made of, and not ending as a `sed` script
 * does (`/`, or a `/` and then one command letter, one digit, or `gp`, `gi`,
 * `gI`): `secrets.yaml` and `/srv/app/credentials` are bare paths, `/x/p` and
 * `s/a/b/g` are not.
 */
const isBarePath = (script: string): boolean =>
  /^[\w.,:=^+%@~/-]*$/.test(script) && !/\/(?:[a-zA-Z0-9=]|g[piI])?$/.test(script);

/**
 * The options of `sed` and `awk` that decide which argument is the script. An
 * option in none of these lists may take a value, so after one no positional
 * argument is taken to be the script.
 */
interface ScriptOptions {
  /** Carries the script, attached (group 1) or in the next argument. */
  readonly script: RegExp;
  /** Names a script FILE, which stays a file candidate. */
  readonly scriptFile: RegExp;
  /** Takes the next argument as a value. */
  readonly value: RegExp;
  /** Takes nothing from the next argument. */
  readonly plain: RegExp;
  readonly isFileFree: (script: string) => boolean;
}

const SED_OPTIONS: ScriptOptions = {
  script: /^(?:-[nrEsuz]*e|--expression(?:=|$))([\s\S]*)$/,
  scriptFile: /^(?:-[nrEsuz]*f|--file(?:=|$))([\s\S]*)$/,
  // None: `-l` takes a value in GNU sed and none in BSD sed, so it is unknown.
  value: /(?!)/,
  // No in-place option (`-i`, `-I`, `--in-place`), so that no edit is excused,
  // and not `--debug`, which prints every line read.
  plain:
    /^(-[nrEsuz]+|--(quiet|silent|regexp-extended|separate|posix|unbuffered|null-data|sandbox|line-length=\d+))$/,
  isFileFree: isFileFreeSedScript,
};

const AWK_OPTIONS: ScriptOptions = {
  script: /^(?:-e|--source(?:=|$))([\s\S]*)$/,
  scriptFile: /^(?:-[fE]|--(?:file|exec)(?:=|$))([\s\S]*)$/,
  // Not `--assign` / `--field-separator`: macOS awk ignores them and their value.
  value: /^-[vF]$/,
  plain: /^(-[vF].+|--(assign|field-separator)=.*|--(posix|traditional|re-interval|sandbox))$/,
  isFileFree: isFileFreeAwkProgram,
};

const SCRIPT_OPTIONS: Readonly<Record<string, ScriptOptions>> = {
  sed: SED_OPTIONS,
  awk: AWK_OPTIONS,
  gawk: AWK_OPTIONS,
};

/** A value attached to its option keeps a quote: `--file='x` -> `x`. */
const unquoted = (value: string): string => value.replace(/^['"]|['"]$/g, "");

/** The script FILE joined to its option (`-fFILE`, `--file=FILE`), if any. */
export function attachedScriptFile(program: string, word: string): string | undefined {
  const attached = SCRIPT_OPTIONS[program]?.scriptFile.exec(word)?.[1];
  return attached ? unquoted(attached) : undefined;
}

/** The arguments to match, and which of them are script text that opens no file. */
export interface ReadArguments {
  readonly args: string[];
  /** Indices into `args`; empty unless `raw` shows that this is certain. */
  readonly scripts: ReadonlySet<number>;
}

/**
 * Find the sed or awk script text that can open no file, from the arguments and
 * the same arguments as written (`raw`). A script FILE attached to its option
 * is added as an argument of its own, so that it is matched like any path.
 */
export function readScriptText(program: string, args: string[], raw: string[]): ReadArguments {
  const options = SCRIPT_OPTIONS[program];
  if (!options) return { args, scripts: new Set() };

  const scripts: number[] = [];
  const scriptFiles: string[] = [];
  let fromOption = false;
  let doubt = false;
  let positional: number | null = null;
  // `option` is what the word must hold, unquoted, before its quoted script.
  const take = (index: number, option: string): void => {
    const word = raw[index] ?? "";
    const script = word.slice(option.length);
    const quoted = word.startsWith(option) && SINGLE_QUOTED.test(script);
    const text = script.slice(1, -1);
    if (quoted && !isBarePath(text) && options.isFileFree(text)) scripts.push(index);
    else doubt = true;
  };

  for (let i = 0; i < args.length; i++) {
    const t = args[i] ?? "";
    if (t === "--") {
      positional ??= i + 1;
      break;
    }
    const script = options.script.exec(t);
    const file = options.scriptFile.exec(t);
    if (script || file) {
      // BSD stops reading options at the first other word.
      if (positional !== null) doubt = true;
      fromOption = true;
      const attached = (script ?? file)?.[1] ?? "";
      if (script) {
        if (attached) take(i, t.slice(0, t.length - attached.length));
        else if (t.endsWith("=")) doubt = true;
        else take(++i, "");
      } else if (attached) scriptFiles.push(unquoted(attached));
      else i++;
    } else if (options.value.test(t)) i++;
    else if (options.plain.test(t)) continue;
    // An unknown option, `gawk -i inplace` among them.
    else if (t.startsWith("-") && t !== "-") doubt = true;
    else positional ??= i;
  }

  if (!fromOption && positional !== null && positional < args.length) take(positional, "");

  // Before a script, no word may be one the shell could drop, split or
  // redirect; after it, no brace list, which could add an option.
  const last = Math.max(-1, ...scripts);
  if (!raw.slice(0, last).every((word) => ONE_WORD.test(word))) doubt = true;
  if (raw.some((word) => word.startsWith("{"))) doubt = true;
  // `awk` and `gawk` stop reading options at a program written as a word, so a
  // later `''-fx` or `$X` is a file name or an assignment to them: no check
  // there. After `gawk -e` they go on reading options, as `sed` does.
  if ((program === "sed" || fromOption) && mayHideAnOption(raw, args)) doubt = true;

  return { args: [...args, ...scriptFiles], scripts: new Set(doubt ? [] : scripts) };
}
