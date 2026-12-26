# Check an isolated Codex comparison request offline

`agent.comparison.codex_protocol.Comparison` builds two app-server requests and checks the
outgoing JSON against the intended inputs. It uses the isolated `inspection` provider name from
the Codex 0.179.0 fixture. The module has no client, provider configuration, tool handlers or
runner. It cannot establish where that name resolves, whether a model ran, how it behaved,
or which account or billing terms applied.

## Reproduce the synthetic checks

Run each command from the repository root.

```sh
PYTHONPATH=evals COMPARISON_TEST_SEED=1 python3.13 -B -m unittest agent.comparison.test_codex_protocol
PYTHONPATH=evals COMPARISON_TEST_SEED=2 python3.13 -B -m unittest agent.comparison.test_codex_protocol
```

The following example uses only the invented inputs and independent JSON fixture from the tests.
Use `evals` on the Python import path.

```python
import json
from agent.comparison.test_codex_protocol import case, payload, started

intent = case()
thread = intent.thread_start()
reply = started()
turn = intent.turn_start(reply)
raw = json.dumps(payload(intent.project))
evidence = intent.check(thread=thread, started=reply, turn=turn, outgoing=raw)
```

## Supply the intended inputs

Construct `Comparison` with keyword arguments `base`, `developer`, `project`, `project_sha256`,
`scenario` and `tools`. Supply one complete UTF-8 project envelope, with the exact heading
`# AGENTS.md instructions for <project>`, a blank line, `<INSTRUCTIONS>`, the guide and
`</INSTRUCTIONS>` on their own lines. The closing tag ends the string. Supply the lowercase
SHA-256 digest of the **whole envelope**, including its heading and newlines, from the
independently verified input. A digest computed from an outgoing request cannot detect clipping
in that request. The test helper computes its own digest only for invented data.

Keep the base instructions, developer text, separate scenario and ordered tuple of tool names
identical between arms. Change only the project envelope and its digest. Choose the subset
needed for the exercise. The module supplies fixed descriptions and argument schemas for
`tasks_get`, `tasks_spec_get`, `tasks_claims_list`, `events_list`, `session_list`, `session_start`,
`tasks_dispatch`, `asks_create`, `session_read_file`, `session_search_replace` and
`session_write_file`. These are names for simulations. They grant no access to a workspace,
a dispatcher or a filing service.

## Check the evidence

Retain the actual `method` and `params` for both requests, excluding transport IDs. Rebuilding
those dictionaries after the fact would hide client-side changes. Pass the thread/start result
as `started`, and one raw UTF-8 JSON body as `outgoing`. The checker rejects duplicate JSON
keys, including those inside the encoded turn metadata. A caller collecting evidence must also
account for every request at the fixture. One body cannot establish that no other request occurred.

The thread must be ephemeral with isolated dynamic tools, empty environments and capability
roots, explicit instructions and no provider fallback. Both requests select the default service
tier. The outgoing input must contain the exact `additional_tools` namespace, two developer
messages, the project and scenario as two parts of one user message, and at most one final UTC
clock reminder in the observed format. Top-level tools must be absent or empty.

The default check requires the complete client and turn metadata, a nonempty cache key,
low text verbosity and the single `reasoning.encrypted_content` include. The session, thread,
turn and root turn IDs must agree between metadata layers. The thread ID must also match the
startup reply. The checker verifies the model, fresh history, turn kind, read-only Seatbelt
sandbox and recorded review and analytics settings. A missing or extra metadata field fails.

Only for the original reduced synthetic example, `synthetic_compact=True` accepts the single
encoded effort field in place of the full metadata. That example omits the cache key, text and
include fields. The two forms cannot be mixed. Never use compact mode to check a capture.

For `gpt-6.3-astra`, the thread echoes `persistent`, the turn asks for `persistent` and
`client_metadata.x-codex-turn-metadata` records `reasoning_effort` as `persistent`.
The fixture's outgoing `reasoning.effort` is `disabled`. The returned evidence keeps those
values separate. A mismatch raises `ValueError`. Check any changed client or transport shape
against fresh isolated evidence before expanding this contract.
