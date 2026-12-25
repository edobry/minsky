/** What a credential change left on disk, as the server words it. */
export function CredentialFileNote({ note }: { note: string }) {
  return (
    <div
      className="rounded bg-accent/20 px-2 py-1.5 text-xs text-foreground break-words"
      role="status"
    >
      {note}
    </div>
  );
}
