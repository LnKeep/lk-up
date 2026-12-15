// A comment body with its mentions as chips (contracts §47): `@[Name](person id)` renders as
// `@Name`; everything else is the text as written. Used by the timelines of work orders,
// requests, the asset history and the comments of locations.

import { splitMentions } from "@lkup/schema";

export function MentionText({ body, className }: { body: string; className?: string }) {
  const parts = splitMentions(body);
  return (
    <span className={className}>
      {parts.map((part, index) =>
        typeof part === "string" ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: the parts are positional text, never reordered
          <span key={index}>{part}</span>
        ) : (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: the same person may be mentioned twice
            key={index}
            className="mention"
            data-person-id={part.person_id}
            data-testid="mention-chip"
          >
            @{part.name}
          </span>
        ),
      )}
    </span>
  );
}
