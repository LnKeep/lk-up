// Skills on work orders and PM schedules (contracts §87): the **Required skills** picker of the work
// order form and the PM form, the line on the work order card, and the **warning** shown wherever
// someone is assigned (the form, the card, the calendar's Team week drop, bulk Change… assignee):
// «Ann has no valid Forklift (expired 3 Mar 2026)». The warning only informs — nothing here stops
// a save, and the authority refuses nothing for it.

import { useLingui } from "@lingui/react/macro";
import type { EditableState } from "@lkup/sync";
import { useCallback, useId } from "react";
import {
  formatCalendarDate,
  REQUIRED_SKILLS_MAX,
  requiredSkillsOf,
  type SkillWarning,
  skillsFromText,
  skillsInScope,
  skillsText,
  useSkills,
  useWarningData,
  warningsFor,
} from "../lib/skills.ts";
import { isOpenWork, statusOf, usePersonNames } from "../lib/work-orders.tsx";
import { fieldString } from "../sync/replica.ts";
import "./skills.css";
import { onlyWithModule } from "./ModuleOnly.tsx";

/** One warning in words: «Ann has no valid Forklift (expired 3 Mar 2026)». */
export function useSkillWarningText(): (w: SkillWarning, name: string) => string {
  const { t, i18n } = useLingui();
  const locale = i18n.locale;
  return useCallback(
    (w: SkillWarning, name: string) => {
      const skill = w.skill;
      const date = w.valid_until ? formatCalendarDate(w.valid_until, locale) : "";
      switch (w.reason) {
        case "expired":
          return t`${name} has no valid ${skill} (expired ${date})`;
        case "ends_before_due":
          return t`${name} has no valid ${skill} on the due date (it ends ${date})`;
        default:
          return t`${name} has no valid ${skill}`;
      }
    },
    [t, locale],
  );
}

/** The warnings under an assignee, one line each; nothing when there are none. */
export function SkillWarnings({
  warnings,
  name,
  testId = "skill-warnings",
}: {
  warnings: readonly SkillWarning[];
  name: string;
  testId?: string;
}) {
  const { t } = useLingui();
  const text = useSkillWarningText();
  if (warnings.length === 0) return null;
  return (
    <div className="skill-warnings" role="status" data-testid={testId}>
      {warnings.map((w) => (
        <p key={w.skill_id} className="wo__warn">
          {text(w, name)}
        </p>
      ))}
      <p className="ui-muted skill-warnings__note">{t`You can still assign them.`}</p>
    </div>
  );
}

/**
 * **Required skills** of a form: a box per live skill of the organization and of `siteId`; a skill
 * the record already names that no longer fits (deleted, another site) stays ticked with
 * «(removed)» until unticked. `value` is the form's encoding (`skillsText`).
 */
function RequiredSkillsFieldBody({
  siteId,
  value,
  onChange,
  disabled,
}: {
  siteId: string | null;
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
}) {
  const { t } = useLingui();
  const id = useId();
  const skills = useSkills();
  const chosen = skillsFromText(value);
  const options = skillsInScope(skills.live, siteId);
  const kept = chosen.filter((s) => !options.some((o) => o.id === s));
  if (options.length === 0 && kept.length === 0) return null;
  const toggle = (skillId: string, on: boolean) => {
    const next = on ? [...chosen, skillId] : chosen.filter((s) => s !== skillId);
    onChange(skillsText(next.slice(0, REQUIRED_SKILLS_MAX)));
  };
  return (
    <fieldset className="ui-field skills-field" data-testid="required-skills" aria-describedby={id}>
      <legend className="ui-field__label">
        {t`Required skills`} <span className="ui-field__opt">{t`optional`}</span>
      </legend>
      <div className="skills-field__boxes">
        {kept.map((skillId) => {
          const skill = skills.byId.get(skillId);
          const name = skill?.name ?? skillId;
          return (
            <label key={skillId} className="skills-field__box">
              <input
                type="checkbox"
                checked
                disabled={disabled}
                onChange={() => toggle(skillId, false)}
              />
              <span>{skill?.deleted ? t`${name} (removed)` : name}</span>
            </label>
          );
        })}
        {options.map((skill) => (
          <label key={skill.id} className="skills-field__box">
            <input
              type="checkbox"
              checked={chosen.includes(skill.id)}
              disabled={
                disabled || (!chosen.includes(skill.id) && chosen.length >= REQUIRED_SKILLS_MAX)
              }
              onChange={(e) => toggle(skill.id, e.target.checked)}
            />
            <span>{skill.name}</span>
          </label>
        ))}
      </div>
      <p id={id} className="ui-field__hint">
        {t`Whoever is assigned should hold a valid certificate for each. Assigning someone without one only warns.`}
      </p>
    </fieldset>
  );
}

/**
 * The warnings of assigning `personId` on a form: the record's site zone and due instant decide
 * «expired» and «ends before the due date».
 */
function AssignWarningsBody({
  personId,
  skills,
  zone,
  dueAt,
  testId,
}: {
  personId: string | null;
  skills: readonly string[];
  zone: string | null;
  dueAt: number | null;
  testId?: string;
}) {
  const data = useWarningData();
  const names = usePersonNames();
  const warnings = warningsFor(data, personId, skills, zone, dueAt);
  if (!personId) return null;
  return (
    <SkillWarnings warnings={warnings} name={names.get(personId) ?? personId} testId={testId} />
  );
}

/**
 * The work order card's **Required skills** line (contracts §87.1) and, under it, the warnings for
 * the current assignee (contracts §87.2) when the reader can know their certificates.
 */
function WoSkillsFactBody({ wo, zone }: { wo: EditableState; zone: string | null }) {
  const { t } = useLingui();
  const skills = useSkills();
  const required = requiredSkillsOf(wo.fields);
  if (required.length === 0) return null;
  const names = required.map((id) => {
    const skill = skills.byId.get(id);
    const name = skill?.name ?? id;
    return skill?.deleted ? t`${name} (removed)` : name;
  });
  const dueAt = typeof wo.fields.due_at === "number" ? wo.fields.due_at : null;
  const open = isOpenWork(statusOf(wo));
  return (
    <>
      <dt>{t`Required skills`}</dt>
      <dd data-testid="wo-skills">
        {names.join(", ")}
        <AssignWarnings
          personId={open ? fieldString(wo, "assignee_id") : null}
          skills={required}
          zone={zone}
          dueAt={dueAt}
          testId="wo-skill-warnings"
        />
      </dd>
    </>
  );
}

/** Contracts §95.1: only while the certifications module is on. */
export const RequiredSkillsField = onlyWithModule("certifications", RequiredSkillsFieldBody);

/** Contracts §95.1: only while the certifications module is on. */
export const WoSkillsFact = onlyWithModule("certifications", WoSkillsFactBody);

/** Contracts §95.1: only while the certifications module is on. */
export const AssignWarnings = onlyWithModule("certifications", AssignWarningsBody);
