/**
 * Credential provider registry (mt#1426).
 *
 * Maps provider id (CLI arg / cockpit selector) to the implementation.
 * `KNOWN_PROVIDER_IDS` is the source of truth for valid `<provider>` arguments.
 */
import type { CredentialProvider } from "../types";
import { supabaseProvider } from "./supabase";
import { supabaseServiceRoleProvider } from "./supabase-service-role";
import { githubProvider } from "./github";
import { anthropicProvider } from "./anthropic";
import { claudeCodeTokenProvider } from "./claude-code-token";
import { railwayProvider } from "./railway";
import { googleProvider } from "./google";
import { telegramProvider } from "./telegram";
import { morphProvider } from "./morph";
import { openaiProvider } from "./openai";
import { cohereProvider } from "./cohere";
import { mistralProvider } from "./mistral";
import { nvidiaProvider } from "./nvidia";
import { tailscaleProvider } from "./tailscale";

const REGISTRY: ReadonlyMap<string, CredentialProvider> = new Map([
  [supabaseProvider.id, supabaseProvider],
  [supabaseServiceRoleProvider.id, supabaseServiceRoleProvider],
  [githubProvider.id, githubProvider],
  [anthropicProvider.id, anthropicProvider],
  [claudeCodeTokenProvider.id, claudeCodeTokenProvider],
  [railwayProvider.id, railwayProvider],
  [googleProvider.id, googleProvider],
  [telegramProvider.id, telegramProvider],
  [morphProvider.id, morphProvider],
  [openaiProvider.id, openaiProvider],
  [cohereProvider.id, cohereProvider],
  [mistralProvider.id, mistralProvider],
  [nvidiaProvider.id, nvidiaProvider],
  [tailscaleProvider.id, tailscaleProvider],
]);

export const KNOWN_PROVIDER_IDS: readonly string[] = Array.from(REGISTRY.keys());

export function getCredentialProvider(id: string): CredentialProvider | undefined {
  return REGISTRY.get(id);
}

/**
 * List providers AVAILABLE in this environment (mt#2419): providers with an
 * `isAvailable` gate are omitted when it returns false (or throws — fail
 * closed to hidden). Deployment-specific providers (telegram → Pulumi stack)
 * thus never surface as broken UI in environments lacking their storage
 * target. `getCredentialProvider` is intentionally ungated so an explicit
 * `credentials add <id>` still works for diagnostics.
 */
export function listCredentialProviders(): readonly CredentialProvider[] {
  return Array.from(REGISTRY.values()).filter((p) => {
    if (!p.isAvailable) return true;
    try {
      return p.isAvailable();
    } catch {
      return false;
    }
  });
}
