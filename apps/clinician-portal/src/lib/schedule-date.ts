/**
 * Calendar-date helpers for the clinician schedule.
 *
 * The schedule picker holds a plain `YYYY-MM-DD` calendar date. "Today" must
 * be the clinician's local calendar date: `toISOString()` gives the UTC date,
 * which is already tomorrow for a clinician west of UTC in the evening.
 */

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** The local calendar date of `now` as `YYYY-MM-DD`. */
export function localDateString(now: Date = new Date()): string {
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

/**
 * Move a `YYYY-MM-DD` calendar date by `days`.
 *
 * Works on the calendar date alone (UTC arithmetic, no local time), so the
 * result never depends on the browser's time zone or a daylight-saving change.
 * An empty or malformed date (for example a cleared date input) shifts from
 * today's local date instead of throwing.
 */
export function shiftDateString(date: string, days: number): string {
  const base = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : localDateString();
  const [year, month, day] = base.split("-").map(Number);
  const shifted = new Date(Date.UTC(year, month - 1, day + days));
  return shifted.toISOString().slice(0, 10);
}
