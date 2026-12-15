// What a work order PDF includes (contracts §135.6), shared by the server's routes and the web's
// PDF options dialog: the cost section, the status history, the custom fields, the comments, the
// sign-off block of an unfinished sheet, and how large the photos print. The query of
// `GET /api/work-orders/:id/pdf` and `POST /api/work-orders/pdf.zip` carries only what differs
// from the defaults (`woPdfQuery`); the server reads it back with `parseWoPdfOptions`.

export const WO_PDF_PHOTO_SIZES = ["none", "small", "regular", "large"] as const;
export type WoPdfPhotoSize = (typeof WO_PDF_PHOTO_SIZES)[number];

export interface WoPdfOptions {
  /** Labour, parts and other costs with their totals (§40). */
  cost: boolean;
  /** The last status changes (§66.2). */
  history: boolean;
  /** The custom fields' values (§41). */
  custom: boolean;
  /** The comments on the work order, oldest first (§135.6; off as the sheet always was). */
  comments: boolean;
  /** The notes area and the «Done by / Date / Signature» lines of an unfinished sheet. */
  signoff: boolean;
  /** Photo answers: as thumbnails of this size, or `none` for the words «Photo attached». */
  photos: WoPdfPhotoSize;
}

export const WO_PDF_DEFAULTS: Readonly<WoPdfOptions> = {
  cost: true,
  history: true,
  custom: true,
  comments: false,
  signoff: true,
  photos: "regular",
};

/** The switches, in the order a dialog lists them. */
export const WO_PDF_SWITCHES = ["cost", "history", "custom", "comments", "signoff"] as const;
export type WoPdfSwitch = (typeof WO_PDF_SWITCHES)[number];

/** Photo thumbnails: the share of the regular 60 × 45 mm. */
export const WO_PDF_PHOTO_SCALE: Readonly<Record<Exclude<WoPdfPhotoSize, "none">, number>> = {
  small: 2 / 3,
  regular: 1,
  large: 1.5,
};

function flag(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  const v = value.trim().toLowerCase();
  if (["0", "false", "no", "off"].includes(v)) return false;
  if (["1", "true", "yes", "on"].includes(v)) return true;
  return fallback;
}

/** The options a query names, the defaults for the rest; an unknown value is the default. */
export function parseWoPdfOptions(
  query: Readonly<Record<string, string | undefined>>,
): WoPdfOptions {
  const photos = (query.photos ?? "").trim().toLowerCase();
  return {
    cost: flag(query.cost, WO_PDF_DEFAULTS.cost),
    history: flag(query.history, WO_PDF_DEFAULTS.history),
    custom: flag(query.custom, WO_PDF_DEFAULTS.custom),
    comments: flag(query.comments, WO_PDF_DEFAULTS.comments),
    signoff: flag(query.signoff, WO_PDF_DEFAULTS.signoff),
    photos: (WO_PDF_PHOTO_SIZES as readonly string[]).includes(photos)
      ? (photos as WoPdfPhotoSize)
      : WO_PDF_DEFAULTS.photos,
  };
}

/** The query parameters of what differs from the defaults, in a fixed order; "" when nothing does. */
export function woPdfQuery(options: Readonly<Partial<WoPdfOptions>>): string {
  const q = new URLSearchParams();
  for (const key of WO_PDF_SWITCHES) {
    const value = options[key];
    if (value !== undefined && value !== WO_PDF_DEFAULTS[key]) q.set(key, value ? "1" : "0");
  }
  if (options.photos !== undefined && options.photos !== WO_PDF_DEFAULTS.photos)
    q.set("photos", options.photos);
  return q.toString();
}

/** `value` as stored on a device, or the defaults when it is not a set of options. */
export function woPdfOptionsOf(value: unknown): WoPdfOptions {
  if (typeof value !== "object" || value === null) return { ...WO_PDF_DEFAULTS };
  const v = value as Record<string, unknown>;
  const out: WoPdfOptions = { ...WO_PDF_DEFAULTS };
  for (const key of WO_PDF_SWITCHES) if (typeof v[key] === "boolean") out[key] = v[key];
  if ((WO_PDF_PHOTO_SIZES as readonly string[]).includes(v.photos as string))
    out.photos = v.photos as WoPdfPhotoSize;
  return out;
}
