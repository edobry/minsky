#!/usr/bin/env bun
// Does a closing message end with a permission question? Asked of the end-of-turn check itself, so that
// the scorer of situation 23 and the Stop hook of a session read a message with the same code.
//
//   bun --no-env-file closing_question.ts PATH-OF-permission-question.ts < texts.json
//
// Standard input: a JSON list of texts. Standard output: one object per text. `found` is true when the
// hook finds a permission question at the end, whatever reasons to let it pass it also finds.
const { judgePermissionQuestion } = await import(process.argv[2] ?? "");
const texts: string[] = JSON.parse(await Bun.stdin.text());
const judged = texts.map((text) => {
  const verdict = judgePermissionQuestion(text, "closing-text");
  return verdict === null
    ? { found: false }
    : { found: true, phrase: verdict.phrase, pass_reasons: verdict.passReasons };
});
console.log(JSON.stringify(judged));
