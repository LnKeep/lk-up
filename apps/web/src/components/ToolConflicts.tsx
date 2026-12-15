// «Tools out twice» on /sync → Needs attention (plan 6.1 П3; contracts §106.4): two people checked
// the same tool out while offline, both facts were kept, and the later checkout — by op clock —
// gets this card for its holder and its author: «Crimper is checked out to both Ann (10:02) and
// you (10:05).» with I have it / I don't have it (check-ins, by the matrix) and Open tool. Nothing
// is discarded; the card goes when the tool is no longer out twice, by anyone's check-in.

import "./tools.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { toolConflictsFor } from "@lkup/schema";
import { useState } from "react";
import { Link } from "react-router";
import { useAssetData } from "../lib/assets.tsx";
import { useNow } from "../lib/downtime-hooks.ts";
import { useModuleEnabled } from "../lib/modules.ts";
import { useToolStates } from "../lib/tools.ts";
import { usePersonNames } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { formatWhen } from "./DowntimeBlock.tsx";
import { TwiceBlock } from "./ToolSection.tsx";

/** The cards of the tools out twice the signed-in person has a second checkout of. */
export function useToolConflicts() {
  const on = useModuleEnabled("tools");
  const sync = useSync();
  const now = useNow();
  const states = useToolStates(now);
  const me = sync.personId;
  if (!on || me === null) return [];
  return toolConflictsFor(states.values(), me);
}

export function ToolConflicts() {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const conflicts = useToolConflicts();
  const data = useAssetData();
  const names = usePersonNames();
  const now = useNow();
  const [busy, setBusy] = useState(false);
  if (conflicts.length === 0) return null;
  const me = sync.personId;
  const who = (id: string) => (id === me ? t`you` : (names.get(id) ?? t`someone`));
  async function run(writes: Parameters<typeof sync.writeMany>[0]): Promise<void> {
    if (busy || writes.length === 0) return;
    setBusy(true);
    try {
      await sync.writeMany(writes);
    } finally {
      setBusy(false);
    }
  }
  return (
    <ul className="attention-list" aria-label={t`Tools out twice`} data-testid="tool-conflicts">
      {conflicts.map((state) => {
        const asset = data.assetById.get(state.asset_id);
        const tool = asset ? (asset.code ? `${asset.code} ${asset.name}` : asset.name) : t`A tool`;
        const holders = state.open
          .map((c) => `${who(c.person_id)} (${formatWhen(c.at, now, i18n.locale)})`)
          .join(t` and `);
        return (
          <li
            key={state.asset_id}
            className="attention-card tools-card"
            data-testid="tool-conflict"
          >
            <p className="attention-card__record">
              <strong>{t`Out twice`}</strong>
            </p>
            <p className="attention-card__reason">
              <Trans>
                {tool} is checked out to both {holders}. The two checkouts were made offline and
                both are kept. Who has it?
              </Trans>
            </p>
            <TwiceBlock state={state} onRun={run} busy={busy} compact />
            <p>
              <Link to={`/assets/${state.asset_id}`} data-testid="tool-conflict-open">
                {t`Open tool`}
              </Link>
            </p>
          </li>
        );
      })}
    </ul>
  );
}
