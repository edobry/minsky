# Gemini and Grok sign-in for the Reviewer in Minikube

When the ChatGPT and Claude plans are out of usage, the Reviewer falls through to Gemini
on the signed-in `agy` program, then Grok on the signed-in `grok` program. Both use plan
capacity. Metered keys (`GOOGLE_AI_API_KEY`, `GEMINI_API_KEY`, `XAI_API_KEY`,
`CURSOR_API_KEY`) stay unset.

A missing program or sign-in is skipped. Reviews then keep failing with
`all_reviewers_out_of_usage` until a plan that can run is signed in.

## Where the programs come from

The pod's first container downloads Linux `agy` 1.6.7 and `grok` 1.0.122 onto the claim
`reviewer-claude`, next to `claude`. It checks each download against the checksum in
`services/reviewer/src/cli-programs.ts`. If a download fails, the Reviewer starts all the
same and that provider stays out of the route.

## What you do, once per program

The Reviewer's `HOME` in the pod is `/tmp`, which is empty after a restart. The CLI child
uses `/state` as `HOME` when `XDG_CONFIG_HOME` is `/state`, so the sign-in files persist
on the Reviewer's state claim.

Do not copy the Mac sign-in into the cluster. Sign in inside a one-off pod that has the
same image, the same `/state` claim, and no Reviewer secrets.

1. Confirm paid overage is off on the Google AI plan and on the Grok plan.
2. After the reviewed change is deployed, start a shell in a pod that mounts `reviewer-state`
   at `/state` and has `agy` and `grok` on `PATH`.
3. For Gemini, run `agy login --no-browser`, open the printed URL, and paste the
   authorization code. Use the personal plan that already has capacity. Headless
   `agy -p=...` uses the cached credentials.
4. For Grok, run:

   ```bash
   grok login --device-auth
   ```

   Open the printed URL on a machine with a browser, approve, and wait until the command
   exits well. This is the headless sign-in. Do not set `XAI_API_KEY`.

5. Restart the Reviewer. A missing sign-in is logged and skipped. Retrigger blocked pull
   requests only after a live review can run on one of those plans.

Anyone who may run commands in the pod, or read the state claim, can use the sign-in.
