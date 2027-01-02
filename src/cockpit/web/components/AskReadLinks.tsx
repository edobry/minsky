/**
 * Operator presentation links on an Ask (mt#7272).
 *
 * Shared by the detail page and the inbox row so a filer can correct a mockup
 * URL without putting it back into `question`.
 */
import { readOperatorPresentation } from "@minsky/shared/operator-presentation";

export function AskReadLinks({ metadata }: { metadata: unknown }) {
  const links = readOperatorPresentation(metadata)?.readLinks;
  if (!links) return null;
  return (
    <ul className="mb-2 space-y-1">
      {links.map((link, index) => (
        <li key={`${link.href}-${index}`}>
          <a
            href={link.href}
            target="_blank"
            rel="noreferrer"
            className="inline-flex min-h-11 items-center font-medium text-primary underline underline-offset-2 [overflow-wrap:anywhere]"
          >
            {link.label}
          </a>
        </li>
      ))}
    </ul>
  );
}
