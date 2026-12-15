// The PDF frame by platform (contracts §60.4): iOS WebKit draws a PDF in a frame as an image at
// its natural size, so the frame is fitted there; the phone app shows no "Open in a new tab".

import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_PAGE_WIDTH,
  fitScale,
  opensInNewTab,
  PAGE_MARGIN,
  pdfPageWidth,
  subframePdfIsImage,
} from "./pdf-frame.ts";

const pdf = (text: string) => new TextEncoder().encode(text);

describe("pdf-frame", () => {
  afterEach(() => {
    delete (globalThis as { Capacitor?: unknown }).Capacitor;
  });

  it("iPhone, iPad and an iPad in desktop mode draw a framed PDF as an image; others do not", () => {
    const iphone =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
    expect(subframePdfIsImage({ userAgent: iphone })).toBe(true);
    expect(subframePdfIsImage({ userAgent: "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)" })).toBe(
      true,
    );
    const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15";
    expect(subframePdfIsImage({ userAgent: mac, platform: "MacIntel", maxTouchPoints: 5 })).toBe(
      true,
    );
    expect(subframePdfIsImage({ userAgent: mac, platform: "MacIntel", maxTouchPoints: 0 })).toBe(
      false,
    );
    const chrome = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/140.0 Safari/537.36";
    expect(subframePdfIsImage({ userAgent: chrome, platform: "Linux x86_64" })).toBe(false);
    expect(subframePdfIsImage(undefined)).toBe(false);
  });

  it("the page width comes from the first MediaBox or CropBox, else null", () => {
    expect(pdfPageWidth(pdf("%PDF-1.4\n3 0 obj << /Type /Page /MediaBox [0 0 612 792] >>"))).toBe(
      612,
    );
    expect(pdfPageWidth(pdf("%PDF-1.7\n<< /MediaBox [ 0 0 595.28 841.89 ] >>"))).toBeCloseTo(
      595.28,
    );
    // a drawing in landscape, the box not at the origin
    expect(pdfPageWidth(pdf("<< /CropBox [-10 -10 1181 832] >>"))).toBe(1191);
    expect(pdfPageWidth(pdf("%PDF-1.5\nstream compressed objects only"))).toBeNull();
    expect(pdfPageWidth(pdf("<< /MediaBox [0 0 0 0] >>"))).toBeNull();
  });

  it("the scale fits the page and its margin into the box and never enlarges", () => {
    const column = 343; // a 375 px phone with 16 px gutters
    const scale = fitScale(column, 612);
    expect(scale).toBeCloseTo(column / (612 + PAGE_MARGIN));
    expect((612 + PAGE_MARGIN) * scale).toBeCloseTo(column);
    expect(fitScale(1200, DEFAULT_PAGE_WIDTH)).toBe(1);
    expect(fitScale(0, 612)).toBe(1);
    expect(fitScale(343, 0)).toBe(1);
  });

  it("Open in a new tab only on the web: the phone app would hand the link to Safari", () => {
    expect(opensInNewTab()).toBe(true);
    (globalThis as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true };
    expect(opensInNewTab()).toBe(false);
  });
});
