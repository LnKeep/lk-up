// `/scan` (plan 5.8; docs/DESIGN_NAV.md item 2, decided 2026-09-26): the page behind the raised
// Scan button in the middle of the tab bar, for every role. It opens the camera at once; a
// machine's label opens the asset (Report a problem, New work order from there), a plant or
// invite QR goes to Connect, and the code field takes a typed code such as `A-0042`. Sent here
// with `state.scanned` (a label link from the phone's own camera that opened nothing, see
// `shell/NativeConnectGate.tsx`) it shows that text's message instead of opening the camera.

import { useLingui } from "@lingui/react/macro";
import { PageHeader } from "@lkup/ui";
import { useLocation } from "react-router";
import { AssetScan } from "../components/AssetScan.tsx";
import { OpeningDatabase } from "../components/OpeningDatabase.tsx";
import { useAssetData, useInstanceId } from "../lib/assets.tsx";
import { useSync } from "../sync/context.tsx";

export function ScanPage() {
  const { t } = useLingui();
  const sync = useSync();
  const data = useAssetData();
  const instanceId = useInstanceId();
  const location = useLocation();
  const scanned = (location.state as { scanned?: unknown } | null)?.scanned;
  const initialText = typeof scanned === "string" ? scanned : undefined;
  if (!sync.ready) {
    return <OpeningDatabase />;
  }
  return (
    <>
      <PageHeader
        title={t`Scan`}
        description={t`Point the camera at the QR on a machine's label, or type the code printed under it.`}
      />
      <AssetScan
        assets={data.assets}
        locations={data.locations}
        instanceId={instanceId}
        autoStart={initialText === undefined}
        initialText={initialText}
      />
    </>
  );
}
