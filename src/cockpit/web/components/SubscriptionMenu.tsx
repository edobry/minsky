import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { cn } from "../lib/utils";

/** Each choice starts just this drive. The adjacent button keeps the usual default. */
export function SubscriptionMenu({
  disabled,
  onClaude,
  onCodex,
  className,
}: {
  disabled: boolean;
  onClaude: () => void;
  onCodex: () => void;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const choices = [
    { label: "Claude Code", hint: "Default", start: onClaude },
    { label: "Codex", hint: "ChatGPT", start: onCodex },
  ];
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            "flex shrink-0 items-center justify-center rounded-r-md border border-l-0 border-border px-1.5 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
            className
          )}
          disabled={disabled}
          aria-label="Choose subscription"
          title="Choose subscription"
        >
          <ChevronDown aria-hidden className="size-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        collisionPadding={8}
        aria-label="Choose subscription"
        className="w-48"
      >
        <div className="px-2 py-1 text-xs text-muted-foreground">Start with subscription</div>
        {choices.map(({ label, hint, start }) => (
          <button
            key={label}
            type="button"
            disabled={disabled}
            onClick={() => {
              setOpen(false);
              start();
            }}
            className="flex w-full items-center justify-between gap-3 rounded-sm px-2 py-1.5 text-sm hover:bg-accent focus-visible:bg-accent focus-visible:outline-none disabled:opacity-50"
          >
            {label}
            <span aria-hidden className="text-xs text-muted-foreground">
              {hint}
            </span>
          </button>
        ))}
      </PopoverContent>
    </Popover>
  );
}
