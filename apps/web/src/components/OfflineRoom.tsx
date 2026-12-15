// The room for pinned documents on this device (contracts §74.2): «Keep offline up to» 250 MB /
// 500 MB (default) / 1 GB / 2 GB / No limit, kept on the device (the Documents page's offline
// box), the line «Offline documents: <used> of <cap>», and the refusal a pin over the cap gets
// — pinned files are never evicted silently; a lowered cap only blocks new pins.

import "../pages/documents.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { Field, Select } from "@lkup/ui";
import { useCallback, useId } from "react";
import { PIN_CAPS, pinnedBytes } from "../lib/doc-cache.ts";
import { checkPinRoom, useDocCacheEntries, usePinCap } from "../lib/doc-open.ts";
import { formatBytes } from "../pages/settings/shared.tsx";

/** «Offline documents: 120 MB of 500 MB» — or «… (no limit)». */
export function OfflineRoomLine() {
  const { t, i18n } = useLingui();
  const { entries } = useDocCacheEntries();
  const [cap] = usePinCap();
  const used = formatBytes(pinnedBytes(entries), i18n.locale);
  const limit = cap === null ? t`no limit` : formatBytes(cap, i18n.locale);
  return (
    <span data-testid="offline-room-line">
      <Trans>
        Offline documents: {used} of {limit}
      </Trans>
    </span>
  );
}

/** The Documents page's offline box: the line and «Keep offline up to». */
export function OfflineRoomBox() {
  const { t, i18n } = useLingui();
  const id = useId();
  const [cap, setCap] = usePinCap();
  return (
    <section className="offline-room" aria-labelledby={`${id}-title`} data-testid="offline-room">
      <h2 id={`${id}-title`} className="wo__section-title">
        <Trans>On this device</Trans>
      </h2>
      <p className="ui-muted offline-room__line">
        <OfflineRoomLine />
      </p>
      <Field
        label={t`Keep offline up to`}
        htmlFor={id}
        hint={t`Pinned documents are kept on this device up to this size. A pin that does not fit is refused; nothing pinned is removed.`}
      >
        <Select
          id={id}
          value={cap === null ? "none" : String(cap)}
          onChange={(e) => setCap(e.target.value === "none" ? null : Number(e.target.value))}
          data-testid="pin-cap"
        >
          {PIN_CAPS.map((choice) => (
            <option key={choice ?? "none"} value={choice === null ? "none" : String(choice)}>
              {choice === null ? t`No limit` : formatBytes(choice, i18n.locale)}
            </option>
          ))}
        </Select>
      </Field>
    </section>
  );
}

/**
 * The check a pin makes first (contracts §74.2): the message to show when the file does not fit
 * on this device, or null when it may be pinned.
 */
export function usePinRefusal(): (file: {
  sha: string | null;
  size: number;
}) => Promise<string | null> {
  const { t, i18n } = useLingui();
  return useCallback(
    async (file) => {
      const room = await checkPinRoom(file);
      if (room.ok) return null;
      const used = formatBytes(room.used, i18n.locale);
      const cap = formatBytes(room.cap, i18n.locale);
      return t`Not enough room for offline documents: ${used} of ${cap}. Unpin something or raise the limit.`;
    },
    [t, i18n.locale],
  );
}
