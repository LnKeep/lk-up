// The audit of the automation rules in words (contracts §119.17 e): what a rule was made to do,
// and what a change did to it — before → after for each field, and a change of owner — for the
// two kinds Settings → Security would otherwise show as raw objects. The ids in the detail are the
// ones the replica names; one it does not know is «Unknown …». The details never hold more than the
// rule's own words (its name and its notes) and ids.

import { useLingui } from "@lingui/react/macro";
import type {
  AutomationAction,
  AutomationConditions,
  AutomationPauseReason,
  AutomationTrigger,
} from "@lkup/schema";
import {
  useActionLabels,
  useActionSentence,
  useConditionLines,
  useRepeatSentence,
  useRuleNames,
  useRuleStateText,
  useTriggerSentence,
} from "./automation-parts.tsx";

const NO_WEBHOOKS: ReadonlyMap<string, string> = new Map();

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The words for the detail of `automation_created` and `automation_updated`; null for any other event. */
export function useAutomationAuditText(): (
  what: string,
  detail: Record<string, unknown> | null,
) => string | null {
  const { t } = useLingui();
  const names = useRuleNames();
  const trigger = useTriggerSentence();
  const repeat = useRepeatSentence();
  const conditionLines = useConditionLines(names);
  const actionLabels = useActionLabels();
  const actionSentence = useActionSentence(names, NO_WEBHOOKS);
  const stateText = useRuleStateText();

  const triggerText = (value: unknown): string => {
    const tr = value as AutomationTrigger;
    return [trigger(tr), repeat(tr)].filter(Boolean).join(" ");
  };
  const conditionText = (value: unknown): string =>
    isRecord(value) ? conditionLines(value as AutomationConditions).join("; ") || "—" : "—";
  const actionText = (value: unknown): string =>
    Array.isArray(value)
      ? (value as AutomationAction[])
          .map((a) => (a.type === "post_webhook" ? actionLabels.post_webhook : actionSentence(a)))
          .join("; ") || "—"
      : "—";
  const siteText = (value: unknown): string =>
    typeof value === "string" ? (names.sites.get(value) ?? t`Unknown site`) : t`All sites`;
  const personText = (value: unknown): string =>
    typeof value === "string" ? (names.people.get(value) ?? t`Unknown person`) : "—";

  return (what, detail) => {
    if (!detail || (what !== "automation_created" && what !== "automation_updated")) return null;
    const name = typeof detail.name === "string" ? detail.name : "";
    try {
      if (what === "automation_created") {
        const conditions = conditionText(detail.conditions);
        return [
          name,
          siteText(detail.site_id),
          triggerText(detail.trigger),
          conditions === "—" ? null : `${t`Only if`}: ${conditions}`,
          `${t`Then`}: ${actionText(detail.actions)}`,
        ]
          .filter((part) => part !== null && part !== "")
          .join(" · ");
      }
      const fields = Array.isArray(detail.fields) ? (detail.fields as string[]) : [];
      const changes = isRecord(detail.changes) ? detail.changes : {};
      const pair = (field: string): [unknown, unknown] => {
        const v = changes[field];
        return Array.isArray(v) ? [v[0], v[1]] : [undefined, undefined];
      };
      const parts: string[] = [name];
      for (const field of fields) {
        const [from, to] = pair(field);
        switch (field) {
          case "name":
            parts.push(`${t`Name`}: ${String(from)} → ${String(to)}`);
            break;
          case "site_id":
            parts.push(`${t`Site`}: ${siteText(from)} → ${siteText(to)}`);
            break;
          case "active": {
            // Switching on a rule that switched itself off: what it had been is in `paused_reason`.
            const was = pair("paused_reason")[0];
            const paused = typeof was === "string" ? (was as AutomationPauseReason) : null;
            parts.push(
              `${t`State`}: ${stateText(from === true, paused)} → ${stateText(to === true, null)}`,
            );
            break;
          }
          case "trigger":
            parts.push(`${t`When`}: ${triggerText(from)} → ${triggerText(to)}`);
            break;
          case "conditions":
            parts.push(`${t`Only if`}: ${conditionText(from)} → ${conditionText(to)}`);
            break;
          case "actions":
            parts.push(`${t`Then`}: ${actionText(from)} → ${actionText(to)}`);
            break;
        }
      }
      if (Array.isArray(detail.owner)) {
        parts.push(`${t`Owner`}: ${personText(detail.owner[0])} → ${personText(detail.owner[1])}`);
      }
      return parts.filter((part) => part !== "").join(" · ");
    } catch {
      return null;
    }
  };
}
