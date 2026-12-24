/**
 * Config Credentials Commands (mt#1426)
 *
 * Operator-facing surface for managing tokens Minsky persists in
 * `~/.config/minsky/config.yaml`. Three commands:
 *
 *   config.credentials.add <provider>    — interactive add (masked paste, validate, store, test)
 *   config.credentials.list              — list configured providers (no values)
 *   config.credentials.remove <provider> — unset a provider's credential
 *
 * No command takes the key as a parameter: a value passed that way lands in
 * shell history, a process listing or a tool call's input. `add` reads it only
 * from the masked prompt in a terminal, and refuses outside the CLI.
 */

import { z } from "zod";
import { CommandCategory, defineCommand } from "../../command-registry";
import { CommonParameters, composeParams } from "../../common-parameters";
import {
  KNOWN_PROVIDER_IDS,
  addCredential,
  getCredentialProvider,
  listCredentials,
  removeCredential,
  recheckCredential,
  recheckAllCredentials,
  type RemoveCredentialResult,
} from "@minsky/domain/credentials";
import { CredentialEntryAbortedError, promptMaskedLine } from "../../../../utils/masked-prompt";

const sharedParams = {
  json: CommonParameters.json,
} as const;

/** Provider-id schema reused across the three commands. */
const providerSchema = z.string().refine((value) => KNOWN_PROVIDER_IDS.includes(value), {
  message: `Provider must be one of: ${KNOWN_PROVIDER_IDS.join(", ")}`,
});

/**
 * config.credentials.add <provider>
 */
export const configCredentialsAddRegistration = defineCommand({
  id: "config.credentials.add",
  category: CommandCategory.CONFIG,
  // The leaf word only: the CLI takes the groups above it from `id`, and a
  // dotted name adds one more level (`credentials add credentials.add`).
  name: "add",
  description:
    "Add a provider's credential (an access token or API key) by pasting it at a masked " +
    "prompt in a terminal. Takes no key parameter; agents use `credentials.request`.",
  requiresSetup: false,
  parameters: composeParams(sharedParams, {
    provider: {
      schema: providerSchema,
      description: `Credential provider id (${KNOWN_PROVIDER_IDS.join(" | ")})`,
      required: true as const,
    },
  }),
  execute: async (params, ctx) => {
    /** A failed add must also fail the CLI process, so scripts and `&&` see it. */
    const failed = <T extends object>(details: T) => {
      if (ctx.interface === "cli") process.exitCode = 1;
      return { success: false as const, json: params.json || false, ...details };
    };

    const provider = getCredentialProvider(params.provider);
    if (!provider) {
      return failed({ error: `Unknown provider: ${params.provider}` });
    }
    if (ctx.interface !== "cli") {
      // Over MCP, stdin and stdout are the protocol: there is nothing to prompt on.
      return failed({
        error:
          "This command reads the key from a masked prompt, so it works only in a terminal. " +
          `Call credentials.request for ${provider.id} instead.`,
      });
    }

    // The acquire guidance goes to stdout on purpose: none of it is sensitive,
    // and the key itself is masked.
    process.stdout.write(`\nProvider: ${provider.displayName}\n`);
    process.stdout.write(`Generate token at: ${provider.acquireUrl}\n`);
    process.stdout.write(`Scope guidance: ${provider.scopeGuidance}\n\n`);
    let token: string;
    try {
      token = await promptMaskedLine({ prompt: "Paste token (hidden): " });
    } catch (error) {
      if (error instanceof CredentialEntryAbortedError) {
        return failed({ error: "Credential entry aborted." });
      }
      return failed({ error: error instanceof Error ? error.message : String(error) });
    }

    if (!token || token.trim().length === 0) {
      return failed({ error: "No token provided." });
    }

    const result = await addCredential(params.provider, token);

    if (!result.validate.ok) {
      return failed({
        provider: result.provider,
        validate: result.validate,
        error: `Validation failed: ${result.validate.detail}`,
      });
    }

    return {
      success: true,
      json: params.json || false,
      provider: result.provider,
      configFilePath: result.stored?.configFilePath,
      validate: { ok: result.validate.ok, detail: result.validate.detail },
      test: result.test
        ? { ok: result.test.ok, detail: result.test.detail, scopeGap: result.test.scopeGap }
        : undefined,
    };
  },
});

/**
 * config.credentials.list
 */
export const configCredentialsListRegistration = defineCommand({
  id: "config.credentials.list",
  category: CommandCategory.CONFIG,
  name: "list",
  // mt#3569: the description states what this command ENUMERATES, not "what
  // exists". The previous wording ("List configured credentials") read as an
  // exhaustive presence check; twice, an agent took a provider's absence from the
  // output as proof no such credential was configured. A listing answers "what I
  // enumerate" — saying so is what stops absence being read as non-existence.
  description:
    "List credential entries: managed providers plus schema-defined AI provider keys " +
    "(presence only, values never displayed). Use `ai providers list` for AI provider status.",
  requiresSetup: false,
  parameters: composeParams(sharedParams, {}),
  execute: async (params, _ctx) => {
    const credentials = await listCredentials();
    return {
      success: true,
      json: params.json || false,
      credentials,
    };
  },
});

/** What `remove` did beyond the stored key, and what it left. */
function removalNote({ alsoUnset, leftSet, backupFiles }: RemoveCredentialResult): string {
  const sentences: string[] = [];
  if (alsoUnset) sentences.push(`Also unset ${alsoUnset.join(", ")}. No key file was deleted.`);
  if (leftSet) {
    sentences.push(`${leftSet.join(", ")} is still set and was left: nothing reads it.`);
  }
  if (backupFiles) {
    sentences.push(
      `Earlier versions of the configuration are still in ${backupFiles.join(", ")} and can ` +
        "hold what was removed. Delete them if no copy should remain."
    );
  }
  return sentences.join(" ");
}

/**
 * config.credentials.remove <provider>
 */
export const configCredentialsRemoveRegistration = defineCommand({
  id: "config.credentials.remove",
  category: CommandCategory.CONFIG,
  name: "remove",
  description: "Remove a configured credential",
  requiresSetup: false,
  parameters: composeParams(sharedParams, {
    provider: {
      schema: providerSchema,
      description: `Credential provider id (${KNOWN_PROVIDER_IDS.join(" | ")})`,
      required: true as const,
    },
  }),
  execute: async (params, _ctx) => {
    const result = await removeCredential(params.provider);
    return {
      success: true,
      json: params.json || false,
      provider: params.provider,
      removed: result.removed,
      ...((result.alsoUnset || result.leftSet || result.backupFiles) && {
        note: removalNote(result),
      }),
    };
  },
});

/**
 * config.credentials.recheck [provider]
 *
 * Re-runs the smoke test on a stored credential. On 401, emits a
 * `credential.invalidated` event (via the sentinel file consumed by
 * CredentialResolver + the cockpit). With no provider, rechecks all
 * configured providers.
 */
export const configCredentialsRecheckRegistration = defineCommand({
  id: "config.credentials.recheck",
  category: CommandCategory.CONFIG,
  name: "recheck",
  description: "Re-test a stored credential and surface 401 invalidations",
  requiresSetup: false,
  parameters: composeParams(sharedParams, {
    provider: {
      schema: providerSchema.optional(),
      description: `Credential provider id (${KNOWN_PROVIDER_IDS.join(" | ")}). Omit to recheck all configured providers.`,
      required: false as const,
    },
  }),
  execute: async (params, _ctx) => {
    if (params.provider) {
      const result = await recheckCredential(params.provider);
      return {
        success: true,
        json: params.json || false,
        results: [result],
      };
    }
    const results = await recheckAllCredentials();
    return {
      success: true,
      json: params.json || false,
      results,
    };
  },
});
