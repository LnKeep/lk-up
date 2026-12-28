import { t } from "@lingui/core/macro";
import { useEffect, useState } from "react";

// A value in monospace that copies itself on click (the Mac's CopyRow): a check mark for a moment
// tells that it went to the clipboard. Where the clipboard is not available nothing is claimed.

/** How long the check mark stays. */
const COPIED_MS = 1_500;

export function CopyRow({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), COPIED_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <button
      type="button"
      className="win-copy"
      data-copied={copied}
      title={copied ? t`Copied` : t`Click to copy`}
      onClick={() => void copy()}
    >
      <span className="win-copy__value ui-mono">{value}</span>
      <svg
        className="win-copy__mark"
        viewBox="0 0 16 16"
        width="14"
        height="14"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {copied ? (
          <path d="M3 8.5l3.2 3.2L13 4.5" />
        ) : (
          <>
            <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
            <path d="M10.5 5.5v-2a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 3.5V9A1.5 1.5 0 0 0 4 10.5h1.5" />
          </>
        )}
      </svg>
    </button>
  );
}
