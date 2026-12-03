/** Job-flow redesign B2: inspection complete step. */
import { jest } from '@jest/globals';
import { createPricingFake, VENDOR, USER, BOOKING } from '../helpers/pricingFake.js';

const { fake, state, seed } = createPricingFake();
jest.unstable_mockModule('../../util/prisma.js', () => ({ default: fake }));
jest.unstable_mockModule('../../socket.js', () => ({ getIO: () => ({ to: () => ({ emit: jest.fn() }) }) }));
const addNotificationJob = jest.fn(async () => ({ id: 1 }));
jest.unstable_mockModule('../../queues/notificationQueue.js', () => ({ addNotificationJob, default: addNotificationJob }));
const svc = await import('../../services/pricingV2Service.js');

const ctx = { bookingId: BOOKING, actorId: VENDOR };
const job = (over = {}) => ({ id: 1, bookingId: BOOKING, checked_in_at: new Date('2026-12-03T05:00:00Z'), inspection_started_at: null, inspection_completed_at: null, work_started_at: null, work_completed_at: null, ...over });
const events = (type) => state.db.events.filter((e) => e.type === type);

beforeEach(() => { jest.clearAllMocks(); seed({ status: 'in_progress', job: job({ inspection_started_at: new Date('2026-12-03T05:05:00Z') }) }); });

test('completes after start', async () => {
  const { status, body } = await svc.completeInspection(ctx);
  expect(status).toBe(200);
  expect(state.db.job.inspection_completed_at).toBeInstanceOf(Date);
  expect(body.job.inspection_completed_at).toEqual(expect.any(String));
  expect(events('inspection_completed')).toHaveLength(1);
  expect(addNotificationJob).not.toHaveBeenCalled();
});

test('409 before start', async () => {
  seed({ status: 'in_progress', job: job() });
  await expect(svc.completeInspection(ctx)).rejects.toMatchObject({ status: 409, code: 'INSPECTION_NOT_STARTED' });
});

test('idempotent repeat writes no event', async () => {
  await svc.completeInspection(ctx);
  const first = state.db.job.inspection_completed_at;
  const { status } = await svc.completeInspection(ctx);
  expect(status).toBe(200);
  expect(events('inspection_completed')).toHaveLength(1);
  expect(state.db.job.inspection_completed_at).toBe(first);
});

test('409 after work completed', async () => {
  state.db.job.work_completed_at = new Date();
  await expect(svc.completeInspection(ctx)).rejects.toMatchObject({ status: 409, code: 'INVALID_STATE' });
});

test('409 BILL_EXISTS when a bill is open', async () => {
  state.db.bills.push({ id: 5, status: 'issued', open_booking_id: BOOKING, number: 'KPX-1', total: 1 });
  await expect(svc.completeInspection(ctx)).rejects.toMatchObject({ status: 409, code: 'BILL_EXISTS' });
});

test('can.complete_inspection mirrors the rule', async () => {
  const can = async () => (await svc.getPricing({ ...ctx, role: 'vendor' })).can.complete_inspection;
  expect(await can()).toBe(true);
  state.db.job.inspection_completed_at = new Date();
  expect(await can()).toBe(false);
  state.db.job.inspection_completed_at = null;
  state.db.job.inspection_started_at = null;
  expect(await can()).toBe(false); // not started
  state.db.job.inspection_started_at = new Date();
  state.db.job.work_completed_at = new Date();
  expect(await can()).toBe(false); // work complete
  state.db.job.work_completed_at = null;
  state.db.bills.push({ id: 5, status: 'issued', open_booking_id: BOOKING, number: 'KPX-1', total: 1 });
  expect(await can()).toBe(false); // bill
  expect((await svc.getPricing({ bookingId: BOOKING, actorId: USER, role: 'user' })).can.complete_inspection).toBe(false);
});

test('pricing view exposes inspection_completed_at', async () => {
  expect((await svc.getPricing({ ...ctx, role: 'vendor' })).job.inspection_completed_at).toBeNull();
  await svc.completeInspection(ctx);
  expect((await svc.getPricing({ ...ctx, role: 'vendor' })).job.inspection_completed_at).toEqual(expect.any(String));
});
