/** Alert shown by a memories panel whose widget query failed or came back degraded. */
export function DegradedBanner({
  testId,
  title,
  reason,
}: {
  testId: string;
  title: string;
  reason: string;
}) {
  return (
    <div
      role="alert"
      data-testid={testId}
      className="rounded-md border border-warn-red/40 bg-warn-red/10 px-2.5 py-2 text-xs"
    >
      <span className="font-medium text-warn-red">{title}</span>
      <span className="text-muted-foreground"> — {reason}</span>
    </div>
  );
}
