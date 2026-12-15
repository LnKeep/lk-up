// A small writer of iCalendar (RFC 5545) for the calendar link (contracts §158): content lines with
// CRLF ends, TEXT values escaped, lines folded at 75 octets without ever splitting a UTF-8
// character, DATE and UTC date-time values. Pure; the rules of what goes in the feed are in
// `calendar-feed.ts`.

/** RFC 5545 §3.1: a content line is at most 75 octets, a fold is CRLF and one space. */
export const ICS_LINE_OCTETS = 75;

/**
 * A TEXT value (RFC 5545 §3.3.11): backslash, semicolon and comma escaped, a line break written
 * `\n`. A bare CR is dropped, so a value can never end the content line it sits in.
 */
export function icsText(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    .replace(/[\\;,]/g, (c) => `\\${c}`)
    .replace(/\n/g, "\\n");
}

/**
 * One content line folded at 75 octets (the first line 75, each continuation 74 plus its leading
 * space), cutting only between characters; the pieces are joined by CRLF, with no CRLF at the end.
 */
export function icsFold(line: string): string {
  const encoder = new TextEncoder();
  if (encoder.encode(line).length <= ICS_LINE_OCTETS) return line;
  const parts: string[] = [];
  let current = "";
  let used = 0;
  // the continuation lines start with a space, which counts as an octet
  let limit = ICS_LINE_OCTETS;
  for (const char of line) {
    const size = encoder.encode(char).length;
    if (used + size > limit) {
      parts.push(current);
      current = "";
      used = 1;
      limit = ICS_LINE_OCTETS;
    }
    current += char;
    used += size;
  }
  parts.push(current);
  return parts.join("\r\n ");
}

/** `20261105` from `2026-11-05`. */
export function icsDate(date: string): string {
  return date.replace(/-/g, "");
}

/** `20261105T153000Z`: an instant as a UTC date-time. */
export function icsUtc(ms: number): string {
  return new Date(ms)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
}

/** One property: `NAME[;PARAM=…]:value`, the value already in its final form. */
export interface IcsProp {
  name: string;
  /** `;VALUE=DATE` and the like, with the leading semicolon. */
  params?: string;
  value: string;
}

export interface IcsEvent {
  uid: string;
  props: readonly IcsProp[];
}

export interface IcsCalendar {
  /** `PRODID`, `X-WR-CALNAME` and the other calendar-level properties. */
  props: readonly IcsProp[];
  events: readonly IcsEvent[];
}

function line(p: IcsProp): string {
  return icsFold(`${p.name}${p.params ?? ""}:${p.value}`);
}

/** The whole document; every line, the last one too, ends with CRLF. */
export function writeCalendar(calendar: IcsCalendar): string {
  const out: string[] = ["BEGIN:VCALENDAR", "VERSION:2.0"];
  for (const p of calendar.props) out.push(line(p));
  for (const event of calendar.events) {
    out.push("BEGIN:VEVENT", icsFold(`UID:${event.uid}`));
    for (const p of event.props) out.push(line(p));
    out.push("END:VEVENT");
  }
  out.push("END:VCALENDAR");
  return `${out.join("\r\n")}\r\n`;
}
