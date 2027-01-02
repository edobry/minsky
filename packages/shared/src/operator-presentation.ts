/**
 * Operator-facing presentation metadata on an Ask (mt#7272).
 *
 * Supporting links (mockups, read-this-first pages) live here so a filing chat
 * can correct them with a metadata-only `asks.edit` without rotating the
 * blocking-wait receipt. Not part of {@link ReceiptScope}.
 */

export const OPERATOR_PRESENTATION_METADATA_KEY = "operatorPresentation";

export interface OperatorPresentationLink {
  label: string;
  href: string;
}

export interface OperatorPresentation {
  readLinks: OperatorPresentationLink[];
}

function isHttpUrl(href: string): boolean {
  try {
    const url = new URL(href);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** Read validated presentation links from ask metadata, if any. */
export function readOperatorPresentation(metadata: unknown): OperatorPresentation | undefined {
  if (typeof metadata !== "object" || metadata === null) return undefined;
  const raw = (metadata as Record<string, unknown>)[OPERATOR_PRESENTATION_METADATA_KEY];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const readLinks = (raw as Record<string, unknown>).readLinks;
  if (!Array.isArray(readLinks) || readLinks.length === 0) return undefined;
  const links: OperatorPresentationLink[] = [];
  for (const entry of readLinks) {
    if (typeof entry !== "object" || entry === null) return undefined;
    const label = (entry as Record<string, unknown>).label;
    const href = (entry as Record<string, unknown>).href;
    if (typeof label !== "string" || typeof href !== "string") return undefined;
    const trimmedLabel = label.trim();
    const trimmedHref = href.trim();
    if (trimmedLabel.length === 0 || !isHttpUrl(trimmedHref)) return undefined;
    links.push({ label: trimmedLabel, href: trimmedHref });
  }
  return { readLinks: links };
}

function isClearedPresentation(raw: unknown): boolean {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const readLinks = (raw as Record<string, unknown>).readLinks;
  return Array.isArray(readLinks) && readLinks.length === 0;
}

/** Throw when `operatorPresentation` is present but malformed. Empty `readLinks` clears. */
export function assertOperatorPresentationMetadata(
  metadata: Record<string, unknown> | undefined
): void {
  if (metadata === undefined) return;
  if (!(OPERATOR_PRESENTATION_METADATA_KEY in metadata)) return;
  const raw = metadata[OPERATOR_PRESENTATION_METADATA_KEY];
  if (isClearedPresentation(raw)) return;
  const parsed = readOperatorPresentation(metadata);
  if (!parsed) {
    throw new Error(
      `operatorPresentation must be { readLinks: [{ label, href }] } with http(s) hrefs`
    );
  }
}
