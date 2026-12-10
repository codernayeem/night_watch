// Timestamp helpers. All business clocks are Dhaka time (UTC+06:00).
const TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(Z|([+-])(\d{2}):(\d{2}))$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
export const DHAKA_OFFSET_MS = 6 * 3600 * 1000;
const DAY_MS = 86400000;

function daysInMonth(y, m) {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** Parse "YYYY-MM-DDTHH:MM:SS+06:00" → epoch ms, or null if malformed. */
export function parseTs(s) {
  if (typeof s !== 'string') return null;
  const m = TS_RE.exec(s);
  if (!m) return null;
  const [y, mo, d, h, mi, se] = m.slice(1, 7).map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo) || h > 23 || mi > 59 || se > 59) return null;
  let off = 0;
  if (m[7] !== 'Z') {
    const oh = Number(m[9]);
    const om = Number(m[10]);
    if (oh > 23 || om > 59) return null;
    off = (oh * 60 + om) * 60000 * (m[8] === '-' ? -1 : 1);
  }
  return Date.UTC(y, mo - 1, d, h, mi, se) - off;
}

/** Parse "YYYY-MM-DD" → day number (days since epoch), or null. */
export function parseDateDay(s) {
  if (typeof s !== 'string') return null;
  const m = DATE_RE.exec(s);
  if (!m) return null;
  const [y, mo, d] = m.slice(1, 4).map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo)) return null;
  return Date.UTC(y, mo - 1, d) / DAY_MS;
}

/** Hour (0-23) a clock in Dhaka showed at this instant. */
export function dhakaHour(ms) {
  return Math.floor((ms + DHAKA_OFFSET_MS) / 3600000) % 24;
}

/** Calendar day number in Dhaka. */
export function dhakaDay(ms) {
  return Math.floor((ms + DHAKA_OFFSET_MS) / DAY_MS);
}

/** Unique id of the Dhaka clock hour (for hold capacity). */
export function dhakaHourBucket(ms) {
  return Math.floor((ms + DHAKA_OFFSET_MS) / 3600000);
}

/** Whole minutes, rounded down. */
export function wholeMinutes(fromMs, toMs) {
  return Math.floor((toMs - fromMs) / 60000);
}
