/**
 * Job-flow redesign B1: same-day check-in guard (owner decision 2026-12-03),
 * started-early notice, and closing a pending early-start request.
 * booking_date is stored as UTC midnight of the IST day the customer chose,
 * so "today" must be the IST calendar date, not the UTC one.
 */
import { jest } from '@jest/globals';
import { createPricingFake, USER, VENDOR, BOOKING } from '../helpers/pricingFake.js';

const { fake, state, seed } = createPricingFake();
jest.unstable_mockModule('../../util/prisma.js', () => ({ default: fake }));
jest.unstable_mockModule('../../socket.js', () => ({ getIO: () => ({ to: () => ({ emit: jest.fn() }) }) }));
const addNotificationJob = jest.fn(async () => ({ id: 1 }));
jest.unstable_mockModule('../../queues/notificationQueue.js', () => ({ addNotificationJob, default: addNotificationJob }));
const svc = await import('../../services/pricingV2Service.js');

const ctx = { bookingId: BOOKING, actorId: VENDOR };
const DAY = new Date('2026-12-03T00:00:00.000Z'); // booking day 3 Dec, 16:30 IST

beforeEach(() => { jest.clearAllMocks(); seed({ booking_date: DAY, booking_time: '16:30' }); });
afterEach(() => jest.useRealTimers());
const at = (iso) => { jest.useFakeTimers({ now: new Date(iso), doNotFake: ['nextTick', 'setImmediate'] }); };

test('refuses check-in the day before (IST)', async () => {
  at('2026-12-02T10:00:00Z'); // 2 Dec 15:30 IST
  await expect(svc.checkIn(ctx, {})).rejects.toMatchObject({ status: 409, code: 'NOT_BOOKING_DAY' });
  expect(state.db.job).toBeNull();
  expect(state.db.booking.status).toBe('confirmed');
});

test('refuses at 23:59 IST the day before', async () => {
  at('2026-12-02T18:29:00Z'); // 2 Dec 23:59 IST
  await expect(svc.checkIn(ctx, {})).rejects.toMatchObject({ code: 'NOT_BOOKING_DAY' });
});

test('allows check-in at 00:30 IST on the booking day (19:00 UTC the previous day)', async () => {
  at('2026-12-02T19:00:00Z'); // 3 Dec 00:30 IST
  const { status } = await svc.checkIn(ctx, {});
  expect(status).toBe(200);
  expect(state.db.job).not.toBeNull();
});

test('allows check-in after the booking date', async () => {
  at('2026-12-05T08:00:00Z');
  expect((await svc.checkIn(ctx, {})).status).toBe(200);
});

test('sends job_started_early before the booked time', async () => {
  at('2026-12-03T05:00:00Z'); // 10:30 IST, booked 16:30
  await svc.checkIn(ctx, {});
  expect(addNotificationJob).toHaveBeenCalledWith(expect.objectContaining({
    recipientId: USER, type: 'job_started_early', title: 'Your service started early',
    body: 'Raj Motors started your Brake service early.',
  }));
});

test('sends job_checked_in at or after the booked time', async () => {
  at('2026-12-03T11:00:00Z'); // exactly 16:30 IST
  await svc.checkIn(ctx, {});
  expect(addNotificationJob).toHaveBeenCalledWith(expect.objectContaining({
    type: 'job_checked_in', title: 'Your service has started',
    body: 'Raj Motors started work on your Brake service.',
  }));
});

test('supersedes a pending early-start request', async () => {
  state.db.earlyStarts.push({ bookingId: BOOKING, status: 'pending' });
  at('2026-12-03T05:00:00Z');
  await svc.checkIn(ctx, {});
  expect(fake.bookingEarlyStart.updateMany).toHaveBeenCalledWith({ where: { bookingId: BOOKING, status: 'pending' }, data: { status: 'superseded' } });
  expect(state.db.earlyStarts[0].status).toBe('superseded');
});
