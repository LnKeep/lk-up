// Settings → Server after a restore (plan 4.3 item 7, 5.2 recovery layer 2): the snapshot's last
// operation, what has come back of the tail since — the journal replay and the devices that
// reconnected — and the known gaps, the numbers below the highest returned one that no returning
// device held yet. The admin sees whether anything is still missing and which numbers.

import { Plural, Trans } from "@lingui/react/macro";
import type { RecoveryInfo } from "../../lib/admin.ts";

export function RecoveryReport({ recovery }: { recovery: RecoveryInfo }) {
  const { count, ranges } = recovery.known_gaps;
  const restoredSeq = recovery.restored_seq;
  const highest = recovery.highest_returned;
  return (
    <section
      className="settings__section"
      aria-labelledby="recovery-title"
      data-testid="recovery-report"
    >
      <h2 id="recovery-title" className="settings__title">
        <Trans>After the restore</Trans>
      </h2>
      <p className="settings__note">
        <Trans>
          This server was restored from a snapshot that ends at operation #{restoredSeq}. Phones and
          browsers bring back what they still hold as they reconnect; a replayed journal counts too.
        </Trans>
      </p>
      <dl className="server__facts">
        <dt>
          <Trans>Brought back</Trans>
        </dt>
        <dd className="ui-mono" data-testid="recovery-returned">
          <Plural value={recovery.returned} one="# operation" other="# operations" />
          {highest === null ? null : (
            <>
              {" "}
              <Trans>(up to #{highest})</Trans>
            </>
          )}
        </dd>
        <dt>
          <Trans>Known gaps</Trans>
        </dt>
        {count === 0 ? (
          <dd data-testid="recovery-gaps" data-count={0}>
            <Trans>None so far</Trans>
          </dd>
        ) : (
          <dd className="server__warn" data-testid="recovery-gaps" data-count={count}>
            <Plural
              value={count}
              one="# operation that no returning device holds yet"
              other="# operations that no returning device holds yet"
            />
          </dd>
        )}
        {ranges.map((r) => (
          <dd key={`${r.epoch_id}:${r.from_seq}`} className="ui-mono" data-testid="recovery-gap">
            {r.from_seq === r.to_seq ? `#${r.from_seq}` : `#${r.from_seq}–#${r.to_seq}`}
          </dd>
        ))}
      </dl>
      <p className="ui-muted">
        <Trans>Counted since the server last started.</Trans>
      </p>
    </section>
  );
}
