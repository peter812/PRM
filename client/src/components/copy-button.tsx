import * as React from "react";
import { Check, Copy } from "lucide-react";
import { Button, type ButtonProps } from "@/components/ui/button";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";

export interface CopyButtonProps extends ButtonProps {
  value: string;
  timeoutMs?: number;
  label?: string;
  copiedLabel?: string;
  onCopied?: () => void;
}

export const CopyButton = React.forwardRef<HTMLButtonElement, CopyButtonProps>(
  (
    {
      value,
      timeoutMs = 2000,
      label,
      copiedLabel = "Copied",
      onCopied,
      onClick,
      type = "button",
      variant = "ghost",
      size,
      ...props
    },
    ref,
  ) => {
    const { copied, copy } = useCopyToClipboard(timeoutMs);

    const handleClick: React.MouseEventHandler<HTMLButtonElement> = async (e) => {
      onClick?.(e);
      if (e.defaultPrevented) {
        return;
      }
      const ok = await copy(value);
      if (ok) {
        onCopied?.();
      }
    };

    const resolvedSize = size ?? (label ? "sm" : "icon");

    return (
      <Button
        ref={ref}
        type={type}
        variant={variant}
        size={resolvedSize}
        onClick={handleClick}
        aria-label={props["aria-label"] ?? (copied ? copiedLabel : "Copy to clipboard")}
        {...props}
      >
        {copied ? (
          <Check className="h-4 w-4 text-emerald-600" />
        ) : (
          <Copy className="h-4 w-4" />
        )}
        {label ? <span>{copied ? copiedLabel : label}</span> : null}
      </Button>
    );
  },
);
CopyButton.displayName = "CopyButton";
