// The line of `/sync` about documents kept on this device (contracts §27): how many pinned, how
// many recent and their size, «Offline documents: <used> of <cap>» (contracts §74.2: the pinned
// files against this device's «Keep offline up to»), and Refresh — a prefetch pass now (failed
// downloads are tried again at once), then the count read again.

import "../pages/documents.css";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@lkup/ui";
import { docCacheSummary } from "../lib/doc-cache.ts";
import { useDocCacheEntries } from "../lib/doc-open.ts";
import { requestDocPrefetch } from "../lib/doc-prefetch.ts";
import { formatBytes } from "../pages/settings/shared.tsx";
import { OfflineRoomLine } from "./OfflineRoom.tsx";

export function DocCacheLine() {
  const { i18n } = useLingui();
  const { entries, reload } = useDocCacheEntries();
  const { pinned, recent, bytes } = docCacheSummary(entries);
  const size = formatBytes(bytes, i18n.locale);
  return (
    <p className="doc-cache-line" data-testid="doc-cache-line">
      <span>
        <Trans>
          Documents on this device: <Plural value={pinned} one="# pinned" other="# pinned" />,{" "}
          <Plural value={recent} one="# recent" other="# recent" /> ({size})
        </Trans>
      </span>{" "}
      <OfflineRoomLine />{" "}
      <Button
        size="sm"
        onClick={() => {
          requestDocPrefetch();
          reload();
        }}
      >
        <Trans>Refresh</Trans>
      </Button>
    </p>
  );
}
