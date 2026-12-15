// Wording of the PM screens (contracts §24): interval units, fixed / floating, checklist item
// kinds, the "every N units" phrase, and the Active / Paused badge. Hooks because the lingui
// macro binds `t` to the component.

import { Plural, useLingui } from "@lingui/react/macro";
import type { ChecklistItemKind, PmIntervalUnit, PmMode } from "@lkup/schema";
import { StatusBadge } from "@lkup/ui";

export interface PmLabels {
  unit: Record<PmIntervalUnit, string>;
  mode: Record<PmMode, string>;
  modeHint: Record<PmMode, string>;
  kind: Record<ChecklistItemKind, string>;
}

export function usePmLabels(): PmLabels {
  const { t } = useLingui();
  return {
    unit: { day: t`days`, week: t`weeks`, month: t`months`, year: t`years` },
    mode: { fixed: t`Fixed calendar`, floating: t`Floating` },
    modeHint: {
      fixed: t`Due dates follow the calendar whether or not the last one was done.`,
      floating: t`The next due date counts from the day the last work order was done.`,
    },
    kind: {
      pass_fail: t`Pass / fail`,
      text: t`Text`,
      number: t`Number`,
      photo: t`Photo`,
      section: t`Section`,
      signature: t`Signature`,
    },
  };
}

/** "Every week", "Every 3 months". */
export function Every({ count, unit }: { count: number; unit: PmIntervalUnit }) {
  switch (unit) {
    case "day":
      return <Plural value={count} one="Every day" other="Every # days" />;
    case "week":
      return <Plural value={count} one="Every week" other="Every # weeks" />;
    case "month":
      return <Plural value={count} one="Every month" other="Every # months" />;
    case "year":
      return <Plural value={count} one="Every year" other="Every # years" />;
  }
}

/** Active schedules are lit; paused ones are not. */
export function PmActiveBadge({ active, testId }: { active: boolean; testId?: string }) {
  const { t } = useLingui();
  return (
    <StatusBadge tone={active ? "run" : "neutral"} data-testid={testId} data-active={active}>
      {active ? t`Active` : t`Paused`}
    </StatusBadge>
  );
}
