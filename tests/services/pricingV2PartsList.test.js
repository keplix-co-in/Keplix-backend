/** Job-flow redesign B3: editable parts-used list + bill snapshot. */
import { jest } from '@jest/globals';
import { createPricingFake, VENDOR, BOOKING } from '../helpers/pricingFake.js';

const { fake, state, seed } = createPricingFake();
jest.unstable_mockModule('../../util/prisma.js', () => ({ default: fake }));
jest.unstable_mockModule('../../socket.js', () => ({ getIO: () => ({ to: () => ({ emit: jest.fn() }) }) }));
const addNotificationJob = jest.fn(async () => ({ id: 1 }));
jest.unstable_mockModule('../../queues/notificationQueue.js', () => ({ addNotificationJob, default: addNotificationJob }));
const svc = await import('../../services/pricingV2Service.js');
const { partsListSchema } = await import('../../validators/pricingV2Validators.js');

const ctx = { bookingId: BOOKING, actorId: VENDOR };
const job = () => ({ id: 1, bookingId: BOOKING, checked_in_at: new Date(), inspection_started_at: null, inspection_completed_at: null, work_started_at: null, work_completed_at: null });
const view = async () => svc.getPricing({ ...ctx, role: 'vendor' });

beforeEach(() => { jest.clearAllMocks(); seed({ status: 'in_progress', job: job() }); });

test('replaces the list in order', async () => {
  await svc.replacePartsUsed(ctx, [{ name: 'Brake pads', quantity: '1' }, { name: 'Engine oil', quantity: '3.5 L' }]);
  const { body } = await svc.replacePartsUsed(ctx, [{ name: 'Oil filter' }, { name: 'Brake pads', quantity: '2' }]);
  expect(body.job.parts.map((p) => [p.name, p.quantity])).toEqual([['Oil filter', null], ['Brake pads', '2']]);
  expect(body.job.parts[0]).toEqual({ id: expect.any(Number), name: 'Oil filter', quantity: null });
  expect(state.db.parts).toHaveLength(2);
  expect(state.db.events.filter((e) => e.type === 'parts_list_saved').at(-1).payload).toEqual({ count: 2 });
});

test('empty list clears', async () => {
  await svc.replacePartsUsed(ctx, [{ name: 'Brake pads' }]);
  const { body } = await svc.replacePartsUsed(ctx, []);
  expect(body.job.parts).toEqual([]);
  expect(state.db.parts).toHaveLength(0);
});

test('can.edit_parts true while active without a bill', async () => {
  expect((await view()).can.edit_parts).toBe(true);
});

test('409 NOT_CHECKED_IN before check-in', async () => {
  seed({ status: 'confirmed' });
  await expect(svc.replacePartsUsed(ctx, [{ name: 'x' }])).rejects.toMatchObject({ status: 409, code: 'NOT_CHECKED_IN' });
});

test('409 when a bill is open, list untouched, can.edit_parts false', async () => {
  await svc.replacePartsUsed(ctx, [{ name: 'Brake pads' }]);
  await svc.issueFinalBill(ctx);
  await expect(svc.replacePartsUsed(ctx, [])).rejects.toMatchObject({ status: 409, code: 'BILL_EXISTS' });
  expect(state.db.parts).toHaveLength(1);
  expect((await view()).can.edit_parts).toBe(false);
});

test('400 on 81-char name, blank name, 31 rows; trims and keeps quantity optional', () => {
  expect(partsListSchema.safeParse({ parts: [{ name: 'a'.repeat(81) }] }).success).toBe(false);
  expect(partsListSchema.safeParse({ parts: [{ name: '   ' }] }).success).toBe(false);
  expect(partsListSchema.safeParse({ parts: [{ name: 'a', quantity: 'q'.repeat(21) }] }).success).toBe(false);
  expect(partsListSchema.safeParse({ parts: Array.from({ length: 31 }, () => ({ name: 'a' })) }).success).toBe(false);
  expect(partsListSchema.parse({ parts: [{ name: '  Pads ', quantity: ' 2 ' }, { name: 'Oil' }] }).parts).toEqual([{ name: 'Pads', quantity: '2' }, { name: 'Oil' }]);
});

test('issueFinalBill snapshots parts into parts_used', async () => {
  await svc.replacePartsUsed(ctx, [{ name: 'Brake pads', quantity: '1' }, { name: 'Oil' }]);
  const { body } = await svc.issueFinalBill(ctx);
  expect(body.bill.parts_used).toEqual([{ name: 'Brake pads', quantity: '1' }, { name: 'Oil', quantity: null }]);
  expect(state.db.bills[0].parts_used).toEqual([{ name: 'Brake pads', quantity: '1' }, { name: 'Oil', quantity: null }]);
  // Rows deleted afterwards (not possible via the API, but the bill is a snapshot).
  state.db.parts = [];
  expect((await view()).bill.parts_used).toHaveLength(2);
});

test('bill parts_used [] when none', async () => {
  const { body } = await svc.issueFinalBill(ctx);
  expect(body.bill.parts_used).toEqual([]);
});

test('legacy notes unchanged', async () => {
  state.db.events.push({ id: 1, type: 'parts_used', payload: { note: 'Fitted pads' }, created_at: new Date() });
  const { body } = await svc.replacePartsUsed(ctx, [{ name: 'Brake pads' }]);
  expect(body.job.parts_used).toEqual([{ note: 'Fitted pads', at: expect.any(String) }]);
});
