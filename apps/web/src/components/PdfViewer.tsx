// A PDF on screen (contracts §27, §50): the in-app frame with "Full screen" and "Open in a new
// tab" above it. Full screen is a layer over the whole app with the file's name and Close on top
// (the owner's ask of 2026-09-27: a manual is hard to read in the page's frame) — not the
// Fullscreen API, which an iPhone gives to videos only.
// The layer is a state of the same container (`doc-viewer--full`, fixed over the app), never a
// second frame and never a move of this one: moving or remounting an `<iframe>` loads its file
// again. So one viewing is one load — for a restricted document (recorded by the server on every
// load) that is one request and one audit row for Open → Full screen → Close (the integrator's
// follow-up to the 0.13.0 phone check).
// The page may hold the state (`full` + `onFullChange`): its bottom bar's Open opens the current
// revision straight in Full screen (contracts §60.4). On iOS a PDF in a frame is an image at its
// natural size, so the frame is laid out as wide as the page and scaled to the column there; the
// phone app has no "Open in a new tab" (`lib/pdf-frame.ts`).
// Shared by the document viewer (this device's copy or a download, a `blob:` URL) and the
// restricted viewer (the server URL with `?token=` on the web, a `blob:` URL in the phone app).
// In the phone app a restricted image or plain-text file is shown here too (contracts §61.1,
// `kind`): an image as an `<img>` in the same box, text in the same frame; Full screen alike.

import "../pages/documents.css";
import { useLingui } from "@lingui/react/macro";
import { cx } from "@lkup/ui";
import { type CSSProperties, useEffect, useRef, useState } from "react";
import {
  DEFAULT_PAGE_WIDTH,
  fitScale,
  opensInNewTab,
  PAGE_MARGIN,
  pdfPageWidth,
  subframePdfIsImage,
} from "../lib/pdf-frame.ts";

/**
 * The page width to fit on iOS (null elsewhere: other browsers fit the page themselves). A `blob:`
 * URL is read here (local bytes, no request); a server URL is never fetched a second time.
 */
function usePageWidth(url: string, pdf: boolean): number | null {
  const fit = pdf && subframePdfIsImage();
  const [width, setWidth] = useState<number | null>(fit ? DEFAULT_PAGE_WIDTH : null);
  useEffect(() => {
    if (!fit || !url.startsWith("blob:")) return;
    let live = true;
    fetch(url)
      .then((res) => res.arrayBuffer())
      .then((buffer) => {
        const found = pdfPageWidth(new Uint8Array(buffer));
        if (live && found) setWidth(found);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [fit, url]);
  return width;
}

/** The frame box's size, followed while it changes (the column, the layer, a rotation). */
function useBoxSize(enabled: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!enabled || !el) return;
    const measure = () => setSize({ width: el.clientWidth, height: el.clientHeight });
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [enabled]);
  return { ref, size };
}

export function PdfViewer({
  url,
  name,
  source,
  testId,
  full: fullProp,
  onFullChange,
  kind = "pdf",
}: {
  url: string;
  name: string;
  /** Where the file comes from (`data-source`): `cache`, `download`, `server`. */
  source: string;
  testId: string;
  /** Full screen held by the page (with `onFullChange`); the viewer holds it otherwise. */
  full?: boolean;
  onFullChange?: (full: boolean) => void;
  /** What the file is: a PDF or plain text in the frame, an image as an `<img>`. */
  kind?: "pdf" | "image" | "text";
}) {
  const { t } = useLingui();
  const [ownFull, setOwnFull] = useState(false);
  const full = fullProp ?? ownFull;
  const setFull = (next: boolean) => {
    if (fullProp === undefined) setOwnFull(next);
    onFullChange?.(next);
  };
  const opener = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const wasFull = useRef(false);
  const pageWidth = usePageWidth(url, kind === "pdf");
  const box = useBoxSize(pageWidth !== null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `setFull` changes every render
  useEffect(() => {
    if (!full) {
      // Back from full screen: focus returns to the button that opened it.
      if (wasFull.current) opener.current?.focus();
      wasFull.current = false;
      return;
    }
    wasFull.current = true;
    close.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setFull(false);
    };
    window.addEventListener("keydown", onKey);
    // The page under the layer stays where it was.
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
    };
  }, [full]);

  // iOS: the page laid out at its natural width, scaled to the box (the frame's own scrolling
  // still pages through the file).
  let frameStyle: CSSProperties | undefined;
  if (pageWidth !== null && box.size.width > 0) {
    const scale = fitScale(box.size.width, pageWidth);
    if (scale < 1) {
      frameStyle = {
        width: `${pageWidth + PAGE_MARGIN}px`,
        height: `${Math.ceil(box.size.height / scale)}px`,
        transform: `scale(${scale})`,
        transformOrigin: "0 0",
      };
    }
  }

  // The children keep their slots, so React never moves the frame: only the bar and the links
  // come and go around it.
  return (
    <div
      className={cx("doc-viewer", full && "doc-viewer--full")}
      data-testid={testId}
      data-source={source}
      data-full={full ? "true" : undefined}
      data-kind={kind}
      {...(full ? { role: "dialog", "aria-modal": true, "aria-label": name } : {})}
    >
      {full ? (
        <div className="doc-full__bar on-board" data-testid="doc-full-bar">
          <span className="doc-full__name">{name}</span>
          <button
            ref={close}
            type="button"
            className="doc-full__close"
            onClick={() => setFull(false)}
          >
            {t`Close`}
          </button>
        </div>
      ) : null}
      {/* Above the frame: on a phone the frame fills the screen, the buttons stay in reach. */}
      {full ? null : (
        <p className="doc-viewer__links">
          <button
            ref={opener}
            type="button"
            className="ui-btn ui-btn--sm"
            onClick={() => setFull(true)}
            data-testid="doc-fullscreen"
          >
            {t`Full screen`}
          </button>
          {opensInNewTab() ? (
            <a href={url} target="_blank" rel="noopener noreferrer">
              {t`Open in a new tab`}
            </a>
          ) : null}
        </p>
      )}
      <div ref={box.ref} className="doc-viewer__box" data-fit={frameStyle ? "scaled" : undefined}>
        {kind === "image" ? (
          <img className="doc-viewer__image" src={url} alt={name} />
        ) : (
          <iframe className="doc-viewer__frame" title={name} src={url} style={frameStyle} />
        )}
      </div>
    </div>
  );
}
