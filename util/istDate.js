/**
 * IST helpers for the job-flow check-in rules.
 *
 * `booking_date` is stored as UTC midnight of the IST calendar day the
 * customer chose (see bookingDayKey in util/slots.js), so its UTC date IS the
 * IST day. "Now" must therefore be reduced to its IST calendar date before
 * comparing: at 00:30 IST the UTC date is still yesterday.
 */
import { bookingDayKey, parseTimeToMinutes } from './slots.js';

const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

/** "YYYY-MM-DD" of `now` on the IST calendar. */
export const istDayKey = (now = new Date()) => new Date(now.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);

/**
 * The IST calendar day a stored booking_date belongs to. New rows are UTC
 * midnight (their UTC date is the IST day, via bookingDayKey). Some older
 * clients sent a local-midnight ISO string instead (IST midnight = 18:30Z the
 * previous UTC day); reading those by UTC date would put the booking one day
 * early and let the garage start a day before the real booking day, so any
 * value that is not exactly UTC midnight is read on the IST calendar.
 */
export const bookingIstDayKey = (bookingDate) => {
  const key = bookingDayKey(bookingDate);
  if (key === null) return null;
  const d = bookingDate instanceof Date ? bookingDate : new Date(bookingDate);
  return d.toISOString().endsWith('T00:00:00.000Z') ? key : istDayKey(d);
};

/** True when today (IST) is before the booking's day. Unreadable date -> false (do not block). */
export const isBeforeBookingDay = (bookingDate, now = new Date()) => {
  const key = bookingIstDayKey(bookingDate);
  return key !== null && istDayKey(now) < key;
};

/**
 * The real instant the booking starts (booking_date + booking_time read as
 * IST wall-clock), or null when either part is missing/unreadable.
 */
export const bookingStartInstant = (bookingDate, bookingTime) => {
  const key = bookingIstDayKey(bookingDate);
  const minutes = bookingTime == null ? null : parseTimeToMinutes(bookingTime);
  if (key === null || minutes === null) return null;
  return new Date(new Date(`${key}T00:00:00.000Z`).getTime() + minutes * 60 * 1000 - IST_OFFSET_MS);
};

/** L-09 (audit 2026-12-03): the instant the IST calendar day of `now` began (00:00 IST = 18:30Z the day before). */
export const istDayStart = (now = new Date()) => new Date(`${istDayKey(now)}T00:00:00+05:30`);
