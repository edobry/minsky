# Claude's sign-in for the Reviewer in Minikube

The Reviewer reviews with ChatGPT what Claude wrote, and the other way round. When one plan
is used up, the other one reviews. For the Claude side it needs a token of your Claude plan.
The token is valid for one year. Without it everything runs, but only ChatGPT reviews.

## What you do, once

1. On claude.ai under **Settings > Usage**, check that **Usage credits** are off. While they
   are on, reviews beyond your plan cost money, and the Reviewer cannot see that.
2. Open a normal Terminal window. Do not use a chat or the terminal panel of an app that
   records what is shown. Run:

   ```bash
   claude setup-token
   ```

   The browser opens. Approve, and the token appears in the Terminal window. Copy it.

3. In the same window, run this with the folder that you were given. Paste the token when
   asked. It stays invisible, and it does not get into the history of your shell.

   ```bash
   read -rs "T?Paste the token and press Enter: " && (umask 077 && printf %s "$T" > "FOLDER/CLAUDE_CODE_OAUTH_TOKEN") && clear && echo "Saved"; unset T
   ```

   It must say "Saved". If it shows an error instead, the folder is wrong.

4. Press Cmd+K to remove the token from the window, and copy something else, so that it
   leaves the clipboard.

5. Say that the file is there. Whoever runs the cluster puts the token into it and deletes
   the file. You do the same once a year, when the Reviewer says that the token has expired.

Do not try the token out with `claude` on the Mac. Users have reported that this deleted
the normal sign-in there
([issue 37512](https://github.com/anthropics/claude-code/issues/37512)).

## Putting the token into the cluster

For whoever runs the cluster. The token goes from the file into the Secret `reviewer-env`. No
command shows it or takes it as an argument.

```bash
jq -Rs '{stringData: {CLAUDE_CODE_OAUTH_TOKEN: .}}' FOLDER/CLAUDE_CODE_OAUTH_TOKEN |
  kubectl --context PROFILE --namespace local-minsky patch secret reviewer-env \
    --type=merge --patch-file=/dev/stdin
kubectl --context PROFILE --namespace local-minsky rollout restart deployment/reviewer
kubectl --context PROFILE --namespace local-minsky rollout status deployment/reviewer
kubectl --context PROFILE --namespace local-minsky logs deployment/reviewer | grep claude_sign_in
```

Go on only when this shows `claude_sign_in.present`. Then delete the file. After that the
Secret is the only place that holds the token.

```bash
rm FOLDER/CLAUDE_CODE_OAUTH_TOKEN
```

The Reviewer hands it to the `claude` program in its environment. It is not in the image, the
logs or a process argument, and the program gets none of the Reviewer's other secrets. Anyone
who may read the Secret, or run commands in the pod, can read the token.

## Where the program comes from

The Reviewer's image is public, and Claude Code may not be handed on. So the pod's first
container downloads the program from `downloads.claude.ai`, Anthropic's own address, once per
version. It checks it against the checksum in `services/reviewer/src/claude-program.ts` and
keeps it on the claim `reviewer-claude`. If that fails, the Reviewer starts all the same.

## What the Reviewer says about it

It writes one line at each start.

| Event                       | Meaning                                                                                                                                                             |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude_sign_in.present`    | There is a token. Whether it is accepted shows at the first review.                                                                                                 |
| `claude_sign_in.missing`    | There is none. ChatGPT reviews everything.                                                                                                                          |
| `claude_sign_in.no_program` | The `claude` program is not there. The log of the pod's first container (`kubectl logs deployment/reviewer -c prepare`) says why. It tries again at the next start. |

When a token has expired or was revoked, ChatGPT reviews instead. The header of the review
says "the anthropic sign-in was not accepted", and the log says how to make a new token.

## Making the token invalid

Deleting the key from the Secret and restarting the Reviewer stops its use. It does not make
the token invalid. Anthropic's documentation says that a token can be revoked
([errors](https://code.claude.com/docs/en/errors#oauth-token-revoked-or-expired)) but not
where, and the program has no command for it. According to a guide by someone else, the
tokens are listed on claude.ai under Settings > Claude Code > Authorization tokens. There
are reports that a token deleted there went on working, so check with one review that it is
refused.

## Is this allowed?

Anthropic describes this token for containers
([development containers](https://code.claude.com/docs/en/devcontainer)) and for automatic
reviews of pull requests ([GitHub Actions](https://code.claude.com/docs/en/github-actions)).
It counts against the plan. Not allowed is running other people's requests on your plan
([legal](https://code.claude.com/docs/en/legal-and-compliance)). So this is for your own
Reviewer. Someone else's Reviewer needs their own sign-in.
