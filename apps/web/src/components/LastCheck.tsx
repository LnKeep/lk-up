// «Last: 06:05 · Olga · 1 No» (contracts §170.4): the newest live check of a machine in one muted
// line — under the operator's tile on the scan landing and among the machine's facts for everyone
// else. «… · all Yes» when no answer was a No. The runner's name is their person row when this
// device holds it (an operator reads no colleague's row, §68.2), else the snapshot the check carries.

import { useLingui } from "@lingui/react/macro";
import { type LastCheck, runnerName } from "../lib/inspections.ts";
import { usePersonNames } from "../lib/work-orders.tsx";
import { formatWhen } from "./DowntimeBlock.tsx";

export function LastCheckLine({
  last,
  className,
  testId,
}: {
  last: LastCheck;
  className?: string;
  testId: string;
}) {
  const { t, i18n } = useLingui();
  const names = usePersonNames();
  const time = formatWhen(last.at, Date.now(), i18n.locale);
  const name = runnerName(last, names) ?? t`someone`;
  const no = last.no;
  return (
    <span className={className} data-testid={testId}>
      {no === 0 ? t`Last: ${time} · ${name} · all Yes` : t`Last: ${time} · ${name} · ${no} No`}
    </span>
  );
}
