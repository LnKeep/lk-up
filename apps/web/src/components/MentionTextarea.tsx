// The comment textarea with a mention picker (contracts §47): after `@` the site's people are
// offered by name; ↑/↓ move, Enter or Tab pick, Escape closes, a tap picks on a phone. The text
// shows `@Name`; `onChange` also hands the parent the body to store, with every picked person as
// `@[Name](person id)` (`withMentionMarkup`). Used by the composers on work orders, requests,
// assets and locations.

import { useLingui } from "@lingui/react/macro";
import type { Mention } from "@lkup/schema";
import { cx } from "@lkup/ui";
import {
  type ChangeEvent,
  type KeyboardEvent,
  type SyntheticEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  insertMention,
  type MentionCandidate,
  matchPeople,
  mentionQueryAt,
  withMentionMarkup,
} from "../lib/mentions.ts";
import { fieldString, useLive } from "../sync/replica.ts";

/**
 * The live people with a live membership in `siteId` (every site's when null), by name — who a
 * comment there may address.
 */
export function usePeopleOfSite(siteId: string | null): MentionCandidate[] {
  const people = useLive("person");
  const memberships = useLive("membership");
  return useMemo(() => {
    const ids = new Set<string>();
    for (const m of memberships) {
      if (siteId !== null && fieldString(m, "site_id") !== siteId) continue;
      const person = fieldString(m, "person_id");
      if (person) ids.add(person);
    }
    return people
      .filter((p) => ids.has(p.entity_id))
      .map((p) => ({ person_id: p.entity_id, name: fieldString(p, "name") ?? "" }))
      .filter((p) => p.name !== "")
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [people, memberships, siteId]);
}

export interface MentionTextareaProps {
  id?: string;
  value: string;
  /** The text as shown, and the body to store (the picked mentions as markup). */
  onChange: (text: string, body: string) => void;
  /** Whose names the picker offers: the record's site; null = everyone on this device. */
  siteId: string | null;
  rows?: number;
  placeholder?: string;
  maxLength?: number;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
  "data-testid"?: string;
}

export function MentionTextarea({
  id,
  value,
  onChange,
  siteId,
  rows = 3,
  placeholder,
  maxLength,
  disabled,
  className,
  "aria-label": ariaLabel,
  "data-testid": testId,
}: MentionTextareaProps) {
  const { t } = useLingui();
  const ref = useRef<HTMLTextAreaElement>(null);
  const listId = useId();
  const people = usePeopleOfSite(siteId);
  const [caret, setCaret] = useState(0);
  const [picked, setPicked] = useState<Mention[]>([]);
  const [active, setActive] = useState(0);
  /** The `@` the person dismissed with Escape: no list until they type another. */
  const [dismissed, setDismissed] = useState<number | null>(null);
  /** Where the caret goes once React has written the text of a pick. */
  const [pendingCaret, setPendingCaret] = useState<number | null>(null);

  // A cleared composer (the comment was sent) forgets what was picked.
  useEffect(() => {
    if (value === "") setPicked([]);
  }, [value]);

  // After a pick: the caret after the inserted name (only if the text is still the pick's).
  useEffect(() => {
    if (pendingCaret === null) return;
    const el = ref.current;
    if (el && el.value === value) {
      el.focus();
      el.setSelectionRange(pendingCaret, pendingCaret);
    }
    setPendingCaret(null);
  }, [pendingCaret, value]);

  const query = mentionQueryAt(value, caret);
  const candidates = query && dismissed !== query.start ? matchPeople(people, query.query) : [];
  const open = candidates.length > 0;
  const activeIndex = Math.min(active, Math.max(0, candidates.length - 1));

  function emit(text: string, mentions: readonly Mention[]): void {
    onChange(text, withMentionMarkup(text, mentions));
  }

  function moveCaret(event: SyntheticEvent<HTMLTextAreaElement>): void {
    setCaret(event.currentTarget.selectionStart ?? event.currentTarget.value.length);
  }

  function changed(event: ChangeEvent<HTMLTextAreaElement>): void {
    const text = event.target.value;
    setCaret(event.target.selectionStart ?? text.length);
    setDismissed(null);
    setActive(0);
    emit(text, picked);
  }

  function pick(candidate: MentionCandidate): void {
    if (!query) return;
    const next = insertMention(value, query.start, caret, candidate.name);
    const mentions = [
      ...picked.filter((m) => m.person_id !== candidate.person_id),
      { name: candidate.name, person_id: candidate.person_id },
    ];
    setPicked(mentions);
    setCaret(next.caret);
    setActive(0);
    // The `@Name ` just written is not a query any more: no list until another `@`.
    setDismissed(query.start);
    setPendingCaret(next.caret);
    emit(next.text, mentions);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (!open) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive((a) => Math.min(a + 1, candidates.length - 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (event.key === "Enter" || event.key === "Tab") {
      const candidate = candidates[activeIndex];
      if (candidate) {
        event.preventDefault();
        pick(candidate);
      }
    } else if (event.key === "Escape") {
      event.preventDefault();
      setDismissed(query?.start ?? null);
    }
  }

  return (
    <div className="mention-box">
      <textarea
        ref={ref}
        id={id}
        className={cx("ui-control", "ui-textarea", className)}
        rows={rows}
        value={value}
        placeholder={placeholder}
        maxLength={maxLength}
        disabled={disabled}
        aria-label={ariaLabel}
        data-testid={testId}
        role="combobox"
        aria-autocomplete="list"
        aria-controls={listId}
        aria-expanded={open}
        aria-activedescendant={open ? `${listId}-${activeIndex}` : undefined}
        onChange={changed}
        onKeyDown={onKeyDown}
        onKeyUp={moveCaret}
        onClick={moveCaret}
        onSelect={moveCaret}
      />
      {open ? (
        <div
          id={listId}
          className="mention-picker"
          role="listbox"
          aria-label={t`People to mention`}
          data-testid="mention-picker"
        >
          {candidates.map((c, index) => (
            // biome-ignore lint/a11y/useKeyWithClickEvents: the keyboard drives the list from the textarea (↑/↓, Enter)
            <div
              key={c.person_id}
              id={`${listId}-${index}`}
              role="option"
              tabIndex={-1}
              aria-selected={index === activeIndex}
              className="mention-picker__item"
              data-active={index === activeIndex ? "true" : undefined}
              // Before the textarea's blur: a tap on a phone must land on the pick.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(c)}
              onMouseEnter={() => setActive(index)}
            >
              @{c.name}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
