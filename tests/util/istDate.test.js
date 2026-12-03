/**
 * istDate: booking day key for both stored shapes of booking_date.
 * New rows are UTC midnight of the IST day; some older clients sent a
 * local-midnight ISO string (IST midnight = 18:30Z the previous UTC day).
 */
import { bookingIstDayKey, isBeforeBookingDay, bookingStartInstant } from '../../util/istDate.js';

test('UTC-midnight row keeps its UTC date', () => {
  expect(bookingIstDayKey(new Date('2026-12-03T00:00:00.000Z'))).toBe('2026-12-03');
});

test('legacy IST-midnight row (18:30Z previous day) maps to the IST day', () => {
  expect(bookingIstDayKey(new Date('2026-12-02T18:30:00.000Z'))).toBe('2026-12-03');
});

test('legacy row is not startable the day before', () => {
  const legacy = new Date('2026-12-02T18:30:00.000Z');
  expect(isBeforeBookingDay(legacy, new Date('2026-12-02T10:00:00Z'))).toBe(true);
  expect(isBeforeBookingDay(legacy, new Date('2026-12-02T19:00:00Z'))).toBe(false);
});

test('legacy row start instant uses the IST day', () => {
  const legacy = new Date('2026-12-02T18:30:00.000Z');
  expect(bookingStartInstant(legacy, '16:30').toISOString()).toBe('2026-12-03T11:00:00.000Z');
});

test('unreadable date -> null key, not blocked', () => {
  expect(bookingIstDayKey('nope')).toBeNull();
  expect(isBeforeBookingDay('nope', new Date())).toBe(false);
});
