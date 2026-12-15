// The composer's side of mentions (contracts §47): the person types `@` and a few letters, picks
// a colleague, and sees `@Name` in the text; on submit the names picked become `@[Name](person
// id)` (`mentionMarkup` of @lkup/schema) so the server's rule and the chips find them. Pure
// functions over the text and the caret; `MentionTextarea.tsx` is the control.

import { type Mention, mentionMarkup, mentionName } from "@lkup/schema";

/** Someone the picker may offer. */
export interface MentionCandidate {
  person_id: string;
  name: string;
}

/** The `@query` the caret is in: where the `@` is and what follows it, or null. */
export function mentionQueryAt(
  text: string,
  caret: number,
): { start: number; query: string } | null {
  const head = text.slice(0, Math.max(0, Math.min(caret, text.length)));
  const at = head.lastIndexOf("@");
  if (at < 0) return null;
  // `@` starts a word: at the beginning or after whitespace (`a@b` is an address, not a mention).
  if (at > 0 && !/\s/.test(head.charAt(at - 1))) return null;
  const query = head.slice(at + 1);
  if (/[\r\n]/.test(query) || query.length > 40) return null;
  return { start: at, query };
}

/** Most `limit` people whose name contains `query`, names that start with it first. */
export function matchPeople(
  people: readonly MentionCandidate[],
  query: string,
  limit = 6,
): MentionCandidate[] {
  const q = query.trim().toLocaleLowerCase();
  const scored: Array<{ person: MentionCandidate; rank: number }> = [];
  for (const person of people) {
    const name = person.name.toLocaleLowerCase();
    const rank = q === "" ? 1 : name.startsWith(q) ? 0 : name.includes(q) ? 1 : -1;
    if (rank >= 0) scored.push({ person, rank });
  }
  scored.sort((a, b) => a.rank - b.rank || a.person.name.localeCompare(b.person.name));
  return scored.slice(0, limit).map((s) => s.person);
}

/** `text` with the `@query` at `start…caret` replaced by `@Name ` and the caret after it. */
export function insertMention(
  text: string,
  start: number,
  caret: number,
  name: string,
): { text: string; caret: number } {
  const inserted = `@${mentionName(name)} `;
  const next = text.slice(0, start) + inserted + text.slice(caret);
  return { text: next, caret: start + inserted.length };
}

/**
 * The body to store: every `@Name` of a picked person becomes `@[Name](id)`. Longer names go
 * first so `@Tom Tech` is not cut into `@Tom`; a name typed but never picked stays plain text.
 */
export function withMentionMarkup(text: string, picked: readonly Mention[]): string {
  const byLength = [...picked]
    .map((m) => ({ ...m, name: mentionName(m.name) }))
    .filter((m, i, all) => all.findIndex((o) => o.person_id === m.person_id) === i)
    .sort((a, b) => b.name.length - a.name.length);
  let out = text;
  for (const m of byLength) {
    const needle = `@${m.name}`;
    let from = 0;
    let result = "";
    for (;;) {
      const i = out.indexOf(needle, from);
      if (i < 0) {
        result += out.slice(from);
        break;
      }
      const before = i === 0 ? "" : out.charAt(i - 1);
      const after = out.charAt(i + needle.length);
      // A whole word: nothing letter-like before the `@` or right after the name.
      const whole = !/[\p{L}\p{N}@\]]/u.test(before) && !/[\p{L}\p{N}]/u.test(after);
      result += out.slice(from, i) + (whole ? mentionMarkup(m) : needle);
      from = i + needle.length;
    }
    out = result;
  }
  return out;
}
