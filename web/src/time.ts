import type { DayType } from './types';

// Malaysia is UTC+8 all year (no daylight saving), so a fixed offset is exact.
const KL_OFFSET_MS = 8 * 3600 * 1000;

export interface KlClock {
  ms: number;
  /** Seconds since local midnight, fractional. */
  secOfDay: number;
  /** 0 = Sunday ... 6 = Saturday, in Kuala Lumpur. */
  weekday: number;
}

export function klClock(nowMs: number): KlClock {
  const d = new Date(nowMs + KL_OFFSET_MS);
  const secOfDay =
    d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds() + d.getUTCMilliseconds() / 1000;
  return { ms: nowMs, secOfDay, weekday: d.getUTCDay() };
}

/** Service ids used by the Rapid Rail GTFS feed. */
export function railServiceKey(weekday: number): 'MonFri' | 'Sat' | 'Sun' {
  return weekday === 0 ? 'Sun' : weekday === 6 ? 'Sat' : 'MonFri';
}

export function dayType(weekday: number): DayType {
  return weekday === 0 ? 'sun' : weekday === 6 ? 'sat' : 'wd';
}

const two = (n: number) => String(n).padStart(2, '0');

export function formatKlTime(nowMs: number, seconds = true): string {
  const d = new Date(nowMs + KL_OFFSET_MS);
  const hm = `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
  return seconds ? `${hm}:${two(d.getUTCSeconds())}` : hm;
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function formatKlDate(nowMs: number): string {
  const d = new Date(nowMs + KL_OFFSET_MS);
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

/** Seconds after midnight (may exceed 24 h for trips past midnight) as "HH:MM". */
export function formatSecOfDay(sec: number): string {
  const s = ((Math.round(sec) % 86400) + 86400) % 86400;
  return `${two(Math.floor(s / 3600))}:${two(Math.floor((s % 3600) / 60))}`;
}

export function formatDistance(m: number): string {
  if (m < 950) return `${Math.max(10, Math.round(m / 10) * 10)} m`;
  return `${(m / 1000).toFixed(m < 9500 ? 1 : 0)} km`;
}

export function formatAgo(seconds: number): string {
  if (!Number.isFinite(seconds)) return '';
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s ago`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
}

export function formatMinutes(seconds: number): string {
  if (seconds < 45) return 'now';
  return `${Math.round(seconds / 60)} min`;
}
