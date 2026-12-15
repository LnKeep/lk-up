// Technician capacity (contracts §81.1), pure: how many minutes a person can be planned for in a
// week — their own `person.weekly_capacity_min`, else the organization's `weekly_capacity_hours`
// (40 when absent) — and how a week splits into days: the organization's working days
// (`work_days`, ISO weekdays, Monday–Friday when absent) share the week evenly, the other days
// have none. Shared by the web's load (contracts §81.2), its reports and the tests.

/** A person's hours per week, in minutes, at most a whole week. */
export const WEEKLY_CAPACITY_MIN_MAX = 7 * 24 * 60;
/** The organization's hours per week when it has not set any. */
export const WEEKLY_CAPACITY_HOURS_DEFAULT = 40;
/** The most hours per week the organization's default may say. */
export const WEEKLY_CAPACITY_HOURS_MAX = 168;
/** The working days when the organization has not set any: Monday to Friday (ISO weekdays). */
export const WORK_DAYS_DEFAULT: readonly number[] = Object.freeze([1, 2, 3, 4, 5]);

function settingsObject(settings: unknown): Record<string, unknown> | null {
  return settings && typeof settings === "object" && !Array.isArray(settings)
    ? (settings as Record<string, unknown>)
    : null;
}

/** Whether a value is a valid hours-per-week default (0–168, a finite number). */
export function isWeeklyHours(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= WEEKLY_CAPACITY_HOURS_MAX
  );
}

/** The organization's hours per week: `settings.weekly_capacity_hours` when valid, else 40. */
export function weeklyCapacityHoursOf(settings: unknown): number {
  const value = settingsObject(settings)?.weekly_capacity_hours;
  return isWeeklyHours(value) ? value : WEEKLY_CAPACITY_HOURS_DEFAULT;
}

/** Whether a value is a valid list of working days: distinct ISO weekdays 1–7, at least one. */
export function isWorkDays(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= 7 &&
    value.every((d) => Number.isInteger(d) && d >= 1 && d <= 7) &&
    new Set(value).size === value.length
  );
}

/** The organization's working days, ISO weekdays in order; Monday–Friday when unset or invalid. */
export function workDaysOf(settings: unknown): number[] {
  const value = settingsObject(settings)?.work_days;
  return isWorkDays(value) ? [...value].sort((a, b) => a - b) : [...WORK_DAYS_DEFAULT];
}

/** Whether a value is a valid `person.weekly_capacity_min` (an integer 0–10 080). */
export function isWeeklyCapacityMin(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= WEEKLY_CAPACITY_MIN_MAX
  );
}

/**
 * A person's minutes per week: their own `weekly_capacity_min` when set (0 is a real «not
 * planned»), else the organization's default hours in whole minutes.
 */
export function weeklyCapacityMinOf(personCapacity: unknown, settings: unknown): number {
  if (isWeeklyCapacityMin(personCapacity)) return personCapacity;
  return Math.round(weeklyCapacityHoursOf(settings) * 60);
}

/**
 * A day's capacity in minutes: the week shared evenly by the working days, 0 on the others.
 * `isoWeekday` is 1 (Monday) … 7 (Sunday).
 */
export function dayCapacityMin(
  weekMin: number,
  isoWeekday: number,
  workDays: readonly number[],
): number {
  if (workDays.length === 0 || !workDays.includes(isoWeekday)) return 0;
  return weekMin / workDays.length;
}
