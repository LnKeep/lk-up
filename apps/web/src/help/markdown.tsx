// Contracts §93: the small Markdown of the help pages, rendered to React elements (never HTML
// strings): `##`/`###` headings, paragraphs, `-` and `1.` lists, **bold**, `code` and
// [links](…). A link to an app path (`/settings/teams`) is a router link that closes the sheet; an
// http(s) link opens outside the app; any other target stays plain text. Anything else is text.

import { Fragment, type ReactNode } from "react";
import { Link } from "react-router";

type Block =
  | { kind: "heading"; level: 2 | 3; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "list"; ordered: boolean; items: string[] };

const ITEM = /^\s*(?:([-*])|(\d+)\.)\s+(.*)$/;

/** The blocks of a body (exported for the tests). */
export function parseBlocks(markdown: string): Block[] {
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;
  const flush = () => {
    if (paragraph.length > 0) blocks.push({ kind: "paragraph", text: paragraph.join(" ") });
    paragraph = [];
    if (list) blocks.push({ kind: "list", ...list });
    list = null;
  };
  for (const raw of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trimEnd();
    if (line.trim() === "") {
      flush();
      continue;
    }
    const heading = /^(#{2,3})\s+(.*)$/.exec(line);
    if (heading?.[1] && heading[2] !== undefined) {
      flush();
      blocks.push({ kind: "heading", level: heading[1].length as 2 | 3, text: heading[2] });
      continue;
    }
    const item = ITEM.exec(line);
    if (item && item[3] !== undefined) {
      const ordered = item[2] !== undefined;
      if (paragraph.length > 0 || (list && list.ordered !== ordered)) flush();
      list ??= { ordered, items: [] };
      list.items.push(item[3]);
      continue;
    }
    if (list && /^\s+\S/.test(raw)) {
      // A wrapped list item: an indented line continues the last item.
      list.items[list.items.length - 1] += ` ${line.trim()}`;
      continue;
    }
    if (list) flush();
    paragraph.push(line.trim());
  }
  flush();
  return blocks;
}

const INLINE = /\*\*(.+?)\*\*|`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)/g;

function inline(text: string, onNavigate: () => void): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let n = 0;
  for (const m of text.matchAll(INLINE)) {
    const at = m.index ?? 0;
    if (at > last) out.push(text.slice(last, at));
    last = at + m[0].length;
    const key = n++;
    if (m[1] !== undefined) {
      out.push(<strong key={key}>{inline(m[1], onNavigate)}</strong>);
    } else if (m[2] !== undefined) {
      out.push(<code key={key}>{m[2]}</code>);
    } else if (m[3] !== undefined && m[4] !== undefined) {
      const href = m[4];
      if (href.startsWith("/") && !href.startsWith("//")) {
        out.push(
          <Link key={key} to={href} onClick={onNavigate}>
            {m[3]}
          </Link>,
        );
      } else if (/^https?:\/\//.test(href)) {
        out.push(
          <a key={key} href={href} target="_blank" rel="noreferrer">
            {m[3]}
          </a>,
        );
      } else {
        out.push(<Fragment key={key}>{m[3]}</Fragment>);
      }
    }
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** A help body as elements; `onNavigate` runs when an in-app link is followed (closes the sheet). */
export function HelpMarkdown({
  source,
  onNavigate = () => {},
}: {
  source: string;
  onNavigate?: () => void;
}) {
  return (
    <>
      {parseBlocks(source).map((block, i) => {
        const key = `${block.kind}-${i}`;
        if (block.kind === "heading") {
          return block.level === 2 ? (
            <h3 key={key}>{inline(block.text, onNavigate)}</h3>
          ) : (
            <h4 key={key}>{inline(block.text, onNavigate)}</h4>
          );
        }
        if (block.kind === "list") {
          const items = block.items.map((item, j) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: static text, never reordered
            <li key={j}>{inline(item, onNavigate)}</li>
          ));
          return block.ordered ? <ol key={key}>{items}</ol> : <ul key={key}>{items}</ul>;
        }
        return <p key={key}>{inline(block.text, onNavigate)}</p>;
      })}
    </>
  );
}
